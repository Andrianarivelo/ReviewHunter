import {createStore,get,update} from 'idb-keyval';
import {decode} from './drive.js';
import {peerKey,journal} from './peers.js';

const storage=createStore('reviewhunter-changes-v1','changes');

// Changes live independently of the optional offline copy. Reopening the same file restores them.
// Never save the desktop signing key, the snapshot, or Google credentials here.
export async function openPortable(file) {
  const {papers,sync,links}=await decode(file.stream(),true);
  const mobileKey=sync.mobileKey||await peerKey(sync.key);
  const book=await journal(mobileKey);
  const folder=book.tag;
  return {
    book,mobileKey,
    sync:{pdfs:true,text:true},
    links:links||{},
    papers,
    close() {},
    async changes() {
      const records=await get(folder,storage)||{};
      return Object.entries(records).map(([id,body])=>({id,read:async()=>body}));
    },
    async save(batches) {
      const records=Object.fromEntries(batches.map(b=>[b.id,b.body]));
      await update(folder,old=>({...old,...records}),storage);
    }
  };
}

export async function pull(source,folder,book) {
  const files=await source.changes(folder,book.tag);
  const fresh=new Map();
  for (const file of files) {
    if (book.items.has(file.id) || fresh.has(file.id)) continue;
    const batch=await book.unpack(await file.read());
    if (batch.id!==file.id) throw Error('A change has the wrong file name. Check Drive.');
    fresh.set(file.id,batch);
  }
  book.add(fresh.values());
  return fresh.size;
}

export async function publish(source,folder,sync,book,batches) {
  if (source.save) {
    await source.save(batches);
    book.add(batches);
  } else {
    for (const batch of batches) {
      // A simultaneous import on two devices must never produce duplicate
      // filenames (the desktop checks folder-wide uniqueness). Dedup by batch ID.
      const upload=crypto.randomUUID().replaceAll('-','');
      await source.write(folder,sync,'rh-mobile-'+book.tag+'-'+batch.id+'-'+upload+'.json',batch.body);
      book.add([batch]);
    }
  }
}
