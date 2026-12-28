// Web and Android append authenticated changes, never rewriting the desktop snapshot.
// A separate key space keeps these records out of the desktop inbox.
const enc=new TextEncoder();
const digest=async text=>new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(text)));
const hex=bytes=>Array.from(bytes,n=>n.toString(16).padStart(2,'0')).join('');
export const peerKey=async key=>hex(await digest('ReviewHunter Web + Android v1/'+key));
const idPattern=/^[a-f0-9]{32}$/;
const fields=['title','doi','year','journal','authors','keywords','collections','abstract','starred','note'];
const maxSize=32*1024*1024;
const invalid=()=>new Error('Cannot verify these changes. Choose a changes file from this same library.');
const value=(p,k)=>k==='keywords' ? p.ownKeywords : p[k];

function base64(bytes) {
  let s='';
  for (let i=0;i<bytes.length;i+=8192) s+=String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(s);
}
function unbase64(s) {
  const b=atob(s), bytes=new Uint8Array(b.length);
  for (let i=0;i<b.length;i++) bytes[i]=b.charCodeAt(i);
  return bytes;
}
function validate(op) {
  const add=op?.action==='add';
  if (!add && (!['edit','trash'].includes(op?.action) || typeof op.base!=='string' ||
      !(Number.isSafeInteger(op.id) || /^[a-f0-9]{32}-\d+$/.test(op.id)))) throw invalid();
  if (op.action==='trash') return;
  const v=op.values;
  if (!v || typeof v!=='object' || Object.keys(v).some(k=>!fields.includes(k))) throw invalid();
  for (const k of fields) {
    if (!add && !Object.hasOwn(v,k)) continue;
    if (['authors','keywords','collections'].includes(k)) {
      if (!Array.isArray(v[k]) || v[k].some(x=>typeof x!=='string')) throw invalid();
    } else if (k==='year' ? v[k]!==null && !Number.isSafeInteger(v[k]) :
      typeof v[k] !== (k==='starred'?'boolean':'string')) throw invalid();
  }
  if (op.pdf!==undefined) {
    if (!add || typeof op.pdf!=='string' || (op.text!==undefined && typeof op.text!=='string')) throw invalid();
    op.blob=new Blob([unbase64(op.pdf)],{type:'application/pdf'});
    delete op.pdf;
  }
}

function collides(p, op) {
  if (!p || p.waiting) return true;
  if (p.revision===op.base) return false;
  if (op.action==='trash') return true;
  return Object.keys(op.values).some(k=>{
    const now=JSON.stringify(value(p,k));
    return now!==JSON.stringify(op.previous?.[k]) && now!==JSON.stringify(op.values[k]);
  });
}

// The encrypted wire form is identical in Drive, the device store and manual transfers.
// Verify an entire import before accepting any of its changes.
export async function journal(keyHex) {
  const key=await crypto.subtle.importKey('raw',Uint8Array.from(keyHex.match(/../g),v=>parseInt(v,16)),
    'AES-GCM',false,['encrypt','decrypt']);
  const tag=hex(await digest('library/'+keyHex)).slice(0,24);
  const items=new Map();
  let clock=0;
  async function unpack(body) {
    try {
      if (typeof body!=='string' || body.length>maxSize) throw invalid();
      const {id,iv,data}=JSON.parse(body);
      if (!idPattern.test(id) || typeof id!=='string' || typeof data!=='string') throw invalid();
      const prior=items.get(id);
      if (prior && prior.body===body) return prior;
      if (prior) throw invalid();
      const bytes=await crypto.subtle.decrypt({name:'AES-GCM',iv:unbase64(iv),additionalData:enc.encode(id)},key,unbase64(data));
      const {tick,changes}=JSON.parse(new TextDecoder().decode(bytes));
      if (!Number.isSafeInteger(tick) || tick<=0 || tick>=Number.MAX_SAFE_INTEGER ||
          !Array.isArray(changes) || !changes.length || changes.length>100) throw invalid();
      for (const op of changes) validate(op);
      return {id,tick,changes,body};
    } catch { throw invalid(); }
  }
  return {
    tag, items,
    async prepare(changes,paper) {
      if (!changes.length || changes.length>100) throw Error('Sync up to 100 papers at a time.');
      if (changes[0].action==='edit') {
        changes[0].previous=Object.fromEntries(Object.keys(changes[0].values).map(k=>[k,value(paper,k)]));
      }
      const id=crypto.randomUUID().replaceAll('-',''),iv=crypto.getRandomValues(new Uint8Array(12));
      const plain=enc.encode(JSON.stringify({tick:clock+1,changes}));
      if (plain.length>maxSize*.74) throw Error('This change is too large. Send fewer papers at once.');
      const data=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:enc.encode(id)},key,plain);
      return unpack(JSON.stringify({id,iv:base64(iv),data:base64(new Uint8Array(data))}));
    },
    unpack,
    async readFile(text) {
      let file;
      try { file=JSON.parse(text); } catch { throw invalid(); }
      if (file?.reviewHunter!==tag || !Array.isArray(file.changes)) throw invalid();
      const found=new Map();
      for (const body of file.changes) {
        const batch=await unpack(body);
        if (found.has(batch.id)) throw invalid();
        if (!items.has(batch.id)) found.set(batch.id,batch);
      }
      return [...found.values()];
    },
    export() { return JSON.stringify({reviewHunter:tag,changes:[...items.values()].map(x=>x.body)}); },
    add(batches) {
      for (const batch of batches) {
        items.set(batch.id,batch);
        clock=Math.max(clock,batch.tick);
      }
    },
    render(desktop) {
      const papers=new Map(desktop.map(p=>[p.id,p]));
      const conflicts=[];
      // A logical clock orders dependent edits even with skewed device clocks. Break
      // ties identically on every device. Merge independent fields on the same paper.
      const sorted=[...items.values()].sort((a,b)=>a.tick-b.tick || (a.id<b.id?-1:1));
      for (const {id,changes} of sorted) changes.forEach((op,i)=>{
        const p=papers.get(op.id);
        const v=op.values;
        if (op.action==='add') {
          const uid=id+'-'+i;
          papers.set(uid,{...v,id:uid,revision:id,ownKeywords:v.keywords,terms:[],pdfs:[],
            ...(op.blob?{pdf:op.blob}:{}),fulltext:op.text||''});
        } else if (collides(p,op)) {
          conflicts.push({paper:p?.title||'Missing paper '+op.id,change:op.action==='trash'?'Remove paper':JSON.stringify(v)});
        } else if (op.action==='trash') papers.delete(op.id);
        else {
          const ownKeywords=v.keywords||p.ownKeywords;
          papers.set(op.id,{...p,...v,ownKeywords,keywords:[...new Set([...ownKeywords,...p.terms])],revision:id});
        }
      });
      return {papers:[...papers.values()],conflicts};
    }
  };
}
