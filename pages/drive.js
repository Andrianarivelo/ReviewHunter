// Drive transport for snapshots and immutable web edits. Folder handles, access tokens and file IDs stay in memory.
// The one stored credential is the pairing issued by the desktop app (see readPairing), kept by sync.js.
import {phoneIntent} from './phone.js';
export const manifest = 'ReviewHunter-web-v1.json.gz';
const tokenUrl = 'https://oauth2.googleapis.com/token';
const google = 'https://www.googleapis.com/drive/v3/files';
const safeId = /^[a-zA-Z0-9_-]+$/;
const pdfName = /^[a-f0-9]{64}\.pdf$/;
const maxBytes = 128 * 1024 * 1024;
export const validClient = id => /^\d+-[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/.test(id);
export class AccessLost extends Error {}
// The desktop pairing no longer works: the Google grant was revoked or expired, or the library moved.
export class Unpaired extends AccessLost {}
const pairAgain = 'This browser is no longer paired. On your computer, open ReviewHunter → Settings → Google Drive & Backup and click “Open my library online”.';
export class LibraryUnavailable extends Error {
  constructor(message='',folder='',latestPdf='') {
    super(message);
    this.folder=folder;
    this.latestPdf=latestPdf;
  }
}
const invalid = () => new Error('Invalid web library. Run Sync now on desktop and try again.');

export function validate(data) {
  if (data?.format !== 1 || !Array.isArray(data.papers)) throw invalid();
  const ids = new Set();
  return data.papers.map(p => {
    if (!Number.isSafeInteger(p?.id) || p.id < 1 || ids.has(p.id)) throw invalid();
    ids.add(p.id);
    for (const k of ['title','abstract','doi','journal','fulltext']) if (typeof p[k] !== 'string') throw invalid();
    for (const k of ['authors','keywords','collections','pdfs']) {
      if (!Array.isArray(p[k]) || p[k].some(s=>typeof s!=='string')) throw invalid();
    }
    if (p.pdfs.some(s=>!pdfName.test(s)) || (p.year!==null && !Number.isSafeInteger(p.year))) throw invalid();
    const {id,title,abstract,doi,journal,year,authors,keywords,collections,fulltext,pdfs} = p;
    const terms=p.terms || [];
    if (!Array.isArray(terms) || terms.some(s=>typeof s!=='string')) throw invalid();
    if (data.sync && (!/^[a-f0-9]{64}$/.test(p.revision) || typeof p.note!=='string')) throw invalid();
    return {id,title,abstract,doi,journal,year,authors,keywords:[...new Set([...keywords,...terms])],
      ownKeywords:keywords,terms,collections,fulltext,pdfs,starred:p.starred===true,
      revision:p.revision,note:data.sync ? p.note : ''};
  });
}

export async function decode(stream, portable=false) {
  if (typeof DecompressionStream==='undefined') throw new Error('Update your browser to open a compressed library.');
  const reader = stream.pipeThrough(new DecompressionStream('gzip')).getReader();
  const parts = [];
  let length = 0;
  try {
    while (true) {
      const {value,done} = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length>maxBytes) { await reader.cancel(); throw invalid(); }
      parts.push(value);
    }
    const data=JSON.parse(await new Blob(parts).text());
    if (portable && data.mobile===1 && /^[a-f0-9]{64}$/.test(data.mobileKey)) {
      const links={};
      for (const [file,id] of Object.entries(data.links||{})) {
        if (!pdfName.test(file) || typeof id!=='string' || !safeId.test(id)) throw invalid();
        links[file]='https://drive.google.com/file/d/'+id+'/view';
      }
      return {papers:validate({...data,sync:true}),sync:{mobileKey:data.mobileKey,pdfs:true,text:true},links};
    }
    const sync=data.sync;
    if (!sync || !/^[a-f0-9]{64}$/.test(sync.key) || !/^ReviewHunter Inbox [a-f0-9]{12}$/.test(sync.inbox)
        || !['folder','api'].includes(sync.mode) || !sync.receipts || typeof sync.receipts!=='object') throw invalid();
    return {papers:validate(data),sync};
  } catch { throw invalid(); }
}

// A pairing link ends in "#pair=<code>". The desktop app writes the code as five
// comma-separated, percent-encoded fields: format number, OAuth client (without the common
// suffix), client secret, a refresh token limited to ReviewHunter's own Drive files, and
// the web folder. Every field is checked before it is stored or sent to Google.
export function readPairing(code) {
  try {
    if (typeof code!=='string' || code.length>1500) return null;
    // Some scanners and messengers encode the commas themselves: accept both spellings.
    const fields = code.split(/,|%2C/i).map(decodeURIComponent);
    if (fields.length!==5 || fields[0]!=='1') return null;
    const [,id,secret,token,folder] = fields;
    const client = id+'.apps.googleusercontent.com';
    const plain = /^[\x21-\x7e]{8,512}$/;
    if (!validClient(client) || !plain.test(secret) || !plain.test(token) || !safeId.test(folder)) return null;
    return {v:1,client,secret,token,folder};
  } catch { return null; }
}

// Exchange the paired refresh token for a one-hour access token. Google answers this
// request from any origin. Nothing but Google's token endpoint ever receives the pairing.
async function grant(pair, request) {
  let response;
  try {
    response = await request(tokenUrl, {method:'POST', cache:'no-store', credentials:'omit', referrerPolicy:'no-referrer',
      signal:AbortSignal.timeout(30000),
      body:new URLSearchParams({grant_type:'refresh_token', client_id:pair.client, client_secret:pair.secret, refresh_token:pair.token})});
  } catch { throw new Error('Could not reach Google. Check your connection.'); }
  const data = await response.json().catch(()=>({}));
  if (['invalid_grant','invalid_client','unauthorized_client'].includes(data.error)) throw new Unpaired(pairAgain);
  if (!response.ok || typeof data.access_token!=='string' || !(Number(data.expires_in)>0))
    throw new Error('Google could not renew access. Try again shortly.');
  return {token:data.access_token, limited:data.scope==='https://www.googleapis.com/auth/drive.file', expires:Date.now()+Number(data.expires_in)*1000};
}

// A session that follows the desktop app: no client ID, no sign-in window, no expiry.
export async function paired(pair, request=fetch) {
  const renew = () => grant(pair, request);
  const first = await renew();
  return driveSource(first.token, first.expires, request, {renew, pinned:pair.folder, limited:first.limited});
}

let script;
async function identity() {
  if (window.google?.accounts?.oauth2) return;
  if (!script) script = new Promise((resolve,reject) => {
    const tag = document.createElement('script');
    tag.src = 'https://accounts.google.com/gsi/client';
    tag.onload = resolve;
    tag.onerror = () => { script = null; reject(new Error('Could not load Google sign-in. Check your connection.')); };
    document.head.append(tag);
  });
  return script;
}

export async function authorize(id, mode) {
  if (!validClient(id)) throw new Error('Enter a Web application client ID ending in .apps.googleusercontent.com.');
  const scope = 'https://www.googleapis.com/auth/drive.file' +
    (mode==='folder'?' https://www.googleapis.com/auth/drive.readonly':'');
  await identity();
  return new Promise((resolve,reject) => {
    const client = window.google.accounts.oauth2.initTokenClient({
      client_id:id, scope, include_granted_scopes:false,
      callback:r=>{
        if (!r.access_token || !scope.split(' ').every(s=>r.scope?.split(' ').includes(s)) || !(Number(r.expires_in)>0)) {
          reject(new Error('Drive permission was not granted. Check the client, origin and test user.'));
          return;
        }
        resolve(driveSource(r.access_token, Date.now()+Number(r.expires_in)*1000,fetch,{limited:r.scope==='https://www.googleapis.com/auth/drive.file'}));
      },
      error_callback:()=>reject(new Error('Sign-in closed or blocked. Allow pop-ups and try again.')),
    });
    client.requestAccessToken({prompt:'select_account'});
  });
}

// renew: optional async () => ({token, expires}) used by paired sessions instead of expiring.
// pinned: optional id of the one web folder to read, so no search or choice is needed.
export function driveSource(token, expires, request=fetch, {renew=null, pinned='',limited=false}={}) {
  const controller = new AbortController();
  let renewal = null;
  if (pinned && !safeId.test(pinned)) throw invalid();
  // Return a valid access token, renewing it a minute early (or at once when forced).
  async function bearer(force=false) {
    const ended = () => { if (controller.signal.aborted) throw new AccessLost('Session ended.'); };
    ended();
    if (renew && (force || Date.now()>=expires-60000)) {
      renewal ??= renew().finally(()=>{ renewal=null; });
      const next = await renewal;
      ended();
      ({token,expires,limited} = next);
    }
    if (Date.now()>=expires) throw new AccessLost('Session expired. Sign in again.');
    return token;
  }
  async function get(path, params, upload=null, retry=true) {
    const url = upload ? 'https://www.googleapis.com/upload/drive/v3/files' :
      path==='about' ? 'https://www.googleapis.com/drive/v3/about' : google+path;
    const res = await request(url+'?'+new URLSearchParams(params), {
      ...(upload?{method:'POST',body:upload}:{}),
      headers:{Authorization:'Bearer '+await bearer()}, cache:'no-store', credentials:'omit', referrerPolicy:'no-referrer',
      signal:AbortSignal.any([controller.signal,AbortSignal.timeout(90000)]),
    });
    // A paired token can be rejected early (clock drift, revoked access token): renew once.
    if (res.status===401 && renew && retry) { await bearer(true); return get(path,params,upload,false); }
    if (res.status===401 || res.status===403) throw new AccessLost('Drive access expired or was denied. Check your permissions and sign in again.');
    if (!res.ok) throw new Error('Google Drive could not complete the request. Try again shortly.');
    return res;
  }
  async function find(name,parent) {
    if (name!==manifest && !pdfName.test(name)) throw invalid();
    if (parent && !safeId.test(parent)) throw invalid();
    const q = `name = '${name}' and trashed = false and 'me' in owners` + (parent?` and '${parent}' in parents`:'');
    const files = [];
    let pageToken = '', excluded=false;
    do {
      const res = await get('',{q,spaces:'drive',pageSize:'100',...(pageToken?{pageToken}:{}),
        fields:'nextPageToken,files(id,parents,modifiedTime,version,ownedByMe,shared)'});
      const result = await res.json();
      for (const f of result.files || []) {
        const folder = f.parents?.[0];
        if (f.ownedByMe && f.shared===false && f.id && safeId.test(f.id) && folder && safeId.test(folder)
            && (!parent || parent===folder)) files.push({...f,folder});
        else excluded=true;
      }
      pageToken = result.nextPageToken || '';
    } while (pageToken);
    if (!files.length && name===manifest && excluded)
      throw new LibraryUnavailable('A library was found but its private ownership could not be verified. Check sharing and ownership in My Drive.');
    return files;
  }
  // Earlier desktop builds upload every PDF before the library file. Distinguish
  // a visible private folder from a missing project or account without opening PDFs.
  async function waitingForManifest() {
    const q=`name contains 'ReviewHunter Web ' and mimeType = 'application/vnd.google-apps.folder' and 'me' in owners and trashed=false`;
    const result=await (await get('',{q,fields:'files(id,name,ownedByMe,shared)'})).json();
    const folders=(result.files || []).filter(f=>f.ownedByMe && f.shared===false && f.id && safeId.test(f.id)
      && /^ReviewHunter Web [a-f0-9]{12}$/.test(f.name));
    const folder=pinned ? folders.find(f=>f.id===pinned) : folders[0];
    // The paired folder is gone: the desktop moved its library, so this pairing is over.
    if (pinned && !folder) return new Unpaired(pairAgain);
    if (!pinned && folders.length!==1) return new LibraryUnavailable();
    const query=`'${folder.id}' in parents and mimeType = 'application/pdf' and trashed=false`;
    const pdf=await (await get('',{q:query,fields:'files(createdTime)',orderBy:'createdTime desc',pageSize:'1'})).json();
    return new LibraryUnavailable('',folder.name,pdf.files?.[0]?.createdTime);
  }
  async function create(metadata, body) {
    const boundary='reviewhunter-'+crypto.randomUUID();
    const parts=[`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`,JSON.stringify(metadata),
      `\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n`,body,`\r\n--${boundary}--`];
    const blob=new Blob(parts,{type:'multipart/related; boundary='+boundary});
    const result=await get('',{uploadType:'multipart',fields:'id'},blob);
    return (await result.json()).id;
  }
  async function inbox(name) {
    if (!/^ReviewHunter Inbox [a-f0-9]{12}$/.test(name)) throw invalid();
    const q=`name = '${name}' and mimeType = 'application/vnd.google-apps.folder' and 'root' in parents and 'me' in owners and trashed=false`;
    const found=await (await get('',{q,fields:'files(id,shared,ownedByMe)'})).json();
    if (found.files?.length) {
      const [f]=found.files;
      if (found.files.length!==1 || f.shared!==false || !f.ownedByMe || !safeId.test(f.id))
        throw new Error('The web inbox must be private and unique.');
      return f.id;
    }
    const result=await request(google+'?fields=id',{method:'POST',cache:'no-store',credentials:'omit',
      headers:{Authorization:'Bearer '+await bearer(),'Content-Type':'application/json'},signal:controller.signal,
      body:JSON.stringify({name,mimeType:'application/vnd.google-apps.folder'})});
    if (!result.ok) throw new Error('Could not create a private Drive inbox.');
    return (await result.json()).id;
  }
  return {
    async toPhone(key,code,folder) {
      const current=await bearer();
      if (!limited || !safeId.test(folder) || (pinned && pinned!==folder))
        throw Error('Use Google Drive API sign-in with only the ReviewHunter file permission.');
      return phoneIntent(key,code,current,expires,folder);
    },
    // Limit discovery to the active private folder and key namespace. The journal
    // verifies each body cryptographically before it can affect the view.
    async changes(folder,tag) {
      if (!safeId.test(folder) || (pinned && folder!==pinned) || !/^[a-f0-9]{24}$/.test(tag)) throw invalid();
      const prefix='rh-mobile-'+tag+'-';
      const q=`name contains '${prefix}' and '${folder}' in parents and 'me' in owners and trashed=false`;
      const files=[];
      let pageToken='';
      do {
        const res=await get('',{q,spaces:'drive',pageSize:'100',...(pageToken?{pageToken}:{}),
          fields:'nextPageToken,incompleteSearch,files(id,name,parents,ownedByMe,shared,size)'});
        const list=await res.json();
        if (list.incompleteSearch) throw Error('Drive returned an incomplete list. Check again.');
        for (const f of list.files||[]) {
          if (!f.name?.startsWith(prefix)) continue;
          const match=/^([a-f0-9]{32})-[a-f0-9]{32}\.json$/.exec(f.name.slice(prefix.length));
          if (!match) continue;
          if (!f.id || !safeId.test(f.id) || !f.ownedByMe || f.shared!==false || f.parents?.[0]!==folder ||
              !(Number(f.size)>0 && Number(f.size)<=32*1024*1024)) throw Error('Check the ownership, sharing and size of your mobile changes.');
          files.push({id:match[1],read:async()=>(await get('/'+f.id,{alt:'media'})).text()});
        }
        pageToken=list.nextPageToken||'';
      } while (pageToken);
      return files;
    },
    async write(folder,sync,name,body) {
      const mobile=sync.mode==='api' && /^rh-mobile-[a-f0-9]{24}-[a-f0-9]{32}-[a-f0-9]{32}\.json$/.test(name);
      if (!safeId.test(folder) || (pinned && folder!==pinned) || (!mobile && !/^rh-edit-[a-f0-9]{32}\.json$/.test(name))) throw invalid();
      const parent=sync.mode==='api'?folder:await inbox(sync.inbox);
      const check=await (await get('/'+parent,{fields:'ownedByMe,shared,trashed'})).json();
      if (!check.ownedByMe || check.shared!==false || check.trashed) throw new AccessLost('The Drive folder must be private.');
      await create({name,parents:[parent]},body);
    },
    expires, renews:!!renew, close:()=>{controller.abort(); token=''; renew=null;},
    async account() {
      const {user}=await (await get('about',{fields:'user(emailAddress,displayName)'})).json();
      return user?.emailAddress || user?.displayName || '';
    },
    async libraries() {
      const files = await find(manifest, pinned);
      if (!files.length) throw await waitingForManifest();
      return Promise.all(files.map(async f=>{
        let label = 'Google Drive';
        if (files.length>1) {
          const parent = await get('/'+f.folder,{fields:'name'});
          label = (await parent.json()).name;
        }
        return {key:f.folder, label, modified:f.modifiedTime, version:f.id+':'+f.version,
          read:async()=>decode((await get('/'+f.id,{alt:'media'})).body)};
      }));
    },
    async pdf(folder,name,download=false) {
      const files = await find(name,folder);
      if (files.length!==1) throw new Error('PDF unavailable. Check that Drive has finished copying it and the folder is private.');
      if (download) return (await get('/'+files[0].id,{alt:'media'})).blob();
      return 'https://drive.google.com/file/d/'+files[0].id+'/view';
    },
  };
}

export async function folderSource() {
  const folder = await window.showDirectoryPicker({mode:'readwrite'});
  return {
    close() {},
    async write(_,sync,name,body) {
      if (!/^rh-edit-[a-f0-9]{32}\.json$/.test(name)) throw invalid();
      const file=await folder.getFileHandle(name,{create:true});
      const stream=await file.createWritable();
      await stream.write(body);
      await stream.close();
    },
    async libraries() {
      let file;
      try { file = await (await folder.getFileHandle(manifest)).getFile(); }
      catch (e) {
        if (e.name==='NotFoundError') throw new LibraryUnavailable('Select the ReviewHunter Web folder in My Drive after desktop sync starts.');
        throw new AccessLost('Folder access lost. Open the synced folder again.');
      }
      return [{key:folder.name, label:folder.name, modified:file.lastModified,
        version:file.lastModified+':'+file.size, read:()=>decode(file.stream())}];
    },
    async pdf(_,name) {
      if (!pdfName.test(name)) throw invalid();
      const file = await (await folder.getFileHandle(name)).getFile();
      return URL.createObjectURL(new Blob([file],{type:'application/pdf'}));
    },
  };
}
