// One optional offline import per app profile. A saved file contains only validated
// paper fields, Drive IDs and the Web + Android key. Never copy a desktop secret.
// Keep the non-exportable encryption key and ciphertext together in private IndexedDB.
import {createStore,get,setMany,delMany,update} from 'idb-keyval';

const storage=createStore('reviewhunter-offline-v1','imports');
const active='reviewhunter-open-import';
export function resumeImport() {
  try { return localStorage.getItem(active)==='1'; } catch { return false; }
}
export function selectImport(resume) {
  try {
    if (resume) localStorage.setItem(active,'1');
    else localStorage.removeItem(active);
  } catch {}
}
export async function savedImport() {
  return (await get('info',storage)) || null;
}
export async function saveCount(tag,count) {
  await update('info',info=>info?.tag===tag?{...info,count}:info,storage);
}
export async function forgetImport() {
  await delMany(['copy','info'],storage);
  selectImport(false);
}
export async function saveImport(session,file) {
  const {name,lastModified}=file;
  const info={name,lastModified,tag:session.book.tag,count:session.papers.length};
  const papers=session.papers.map(({ownKeywords,...p})=>({...p,keywords:ownKeywords}));
  const links=Object.fromEntries(Object.entries(session.links).map(([hash,url])=>[hash,url.split('/')[5]]));
  const content=new Blob([JSON.stringify({format:1,mobile:1,papers,links,mobileKey:session.mobileKey})]);
  const data=await new Response(content.stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
  const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv},key,data);
  await setMany([['copy',{key,iv,encrypted,info}],['info',info]],storage);
  return info;
}
export async function readImport() {
  const {key,iv,encrypted,info}=await get('copy',storage);
  const bytes=await crypto.subtle.decrypt({name:'AES-GCM',iv},key,encrypted);
  return new File([bytes],info.name,{type:'application/gzip',lastModified:info.lastModified});
}
