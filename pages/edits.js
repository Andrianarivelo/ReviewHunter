// An immutable signed change set, acknowledged in a later desktop snapshot.
// Only user-facing fields can be changed. Local paths and HTML never cross the boundary.
const fields=['title','doi','year','journal','authors','keywords','collections','abstract','starred','note'];
function pick(p) { return Object.fromEntries(fields.map(k=>[k,k==='keywords'?p.ownKeywords||p.keywords:p[k]])); }

export function change(paper, next) {
  const {id,revision:base}=paper;
  if (!next) return {action:'trash',id,base};
  const before=pick(paper);
  const values=Object.fromEntries(Object.entries(pick(next)).filter(([k,v])=>JSON.stringify(before[k])!==JSON.stringify(v)));
  return {action:'edit',id,base,values};
}

export async function addition(paper, sync) {
  const op={action:'add',values:pick(paper)};
  if (paper.pdf) {
    if (!sync.pdfs) throw new Error('Enable PDF copies on desktop before adding PDFs here.');
    if (paper.pdf.size>16*1024*1024) throw new Error('Add PDFs larger than 16 MiB on desktop.');
    op.pdf=await new Promise((resolve,reject)=>{
      const reader=new FileReader();
      reader.onload=()=>resolve(reader.result.split(',')[1]);
      reader.onerror=()=>reject(new Error('Could not read the PDF.'));
      reader.readAsDataURL(paper.pdf);
    });
    if (sync.text) op.text=paper.fulltext;
  }
  return op;
}

export async function sign(sync,changes) {
  if (!changes.length || changes.length>100) throw new Error('Sync up to 100 papers at a time.');
  const id=crypto.randomUUID().replaceAll('-','');
  const payload=JSON.stringify({id,changes});
  const key=await crypto.subtle.importKey('raw',Uint8Array.from(sync.key.match(/../g),v=>parseInt(v,16)),
    {name:'HMAC',hash:'SHA-256'},false,['sign']);
  const signature=await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(payload));
  const mac=Array.from(new Uint8Array(signature),v=>v.toString(16).padStart(2,'0')).join('');
  const body=JSON.stringify({payload,mac});
  if (new Blob([body]).size>32*1024*1024) throw new Error('This change exceeds 32 MiB. Send fewer papers at once.');
  return {id,body,name:'rh-edit-'+id+'.json'};
}

export function preview(papers,batches) {
  const results=new Map(papers.map(p=>[p.id,p]));
  const additions=[];
  for (const {changes,entries} of batches) {
    if (entries) additions.push(...entries.map(p=>({...p,waiting:true})));
    for (const c of changes) {
      if (c.action==='trash') results.delete(c.id);
      if (c.action==='edit' && results.has(c.id)) {
        const p=results.get(c.id), ownKeywords=c.values.keywords || p.ownKeywords;
        results.set(c.id,{...p,...c.values,ownKeywords,keywords:[...new Set([...ownKeywords,...p.terms])],waiting:true});
      }
    }
  }
  return [...additions,...results.values()];
}
