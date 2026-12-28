import {test} from 'node:test';
import assert from 'node:assert/strict';
import {gzipSync} from 'node:zlib';
import {driveSource,decode} from '../drive.js';
import {journal,peerKey} from '../peers.js';
import {pull,publish} from '../portable.js';
import {phoneRequest,phoneIntent} from '../phone.js';
import {change,addition} from '../edits.js';

const key='ab'.repeat(32), mobileKey=await peerKey(key);
const sync={mode:'api',key,inbox:'ReviewHunter Inbox abcdefabcdef',receipts:{}};
const paper={id:1,title:'Example',year:null,authors:['A Smith'],journal:'',doi:'',abstract:'',starred:false,
  collections:[],keywords:['subject'],ownKeywords:[],terms:['subject'],note:'',revision:'f'.repeat(64),pdfs:[],fulltext:''};
const edit=(book,p,values)=>book.prepare([change(p,{...p,...values})],p);

test('one temporary session, explicit verification, no token in the URL or return link',async()=>{
  const request=await phoneRequest();
  const pub=request.link.split('#phone=')[1],token='test-only-access',expires=Date.now()+3500000;
  await assert.rejects(phoneIntent(pub,'invalid',token,expires,'private'));
  const link=await phoneIntent(pub,request.code,token,expires,'private');
  assert.match(link,/^intent:\/\/web\/.*package=com.andrianarivelo.reviewhunter;end$/);
  assert(!link.includes(token) && !link.includes('private'));
  const data=link.split('/').pop().split('#')[0];
  const other=await phoneRequest();
  await assert.rejects(other.accept(data));
  assert.deepEqual(await request.accept(data),{token,expires,folder:'private'});
  await assert.rejects(request.accept(data));
  const tooBroad=driveSource(token,expires);
  await assert.rejects(tooBroad.toPhone(pub,request.code,'private'),/permission/);
});

test('phone copies never substitute for a desktop manifest and only link to Drive', async()=>{
  const data={mobile:1,format:1,mobileKey,links:{['f'.repeat(64)+'.pdf']:'my-pdf'},papers:[paper]};
  const stream=()=>new Response(gzipSync(JSON.stringify(data))).body;
  await assert.rejects(decode(stream()));
  const copy=await decode(stream(),true);
  assert.deepEqual(Object.values(copy.links),['https://drive.google.com/file/d/my-pdf/view']);
  data.links['f'.repeat(64)+'.pdf']='bad/url';
  await assert.rejects(decode(stream(),true));
});

test('changes merge in either order, without losing edits or overwriting conflicts',async()=>{
  const a=await journal(mobileKey),b=await journal(mobileKey);
  const x=await edit(a,paper,{note:'my private note'}),y=await edit(b,paper,{starred:true});
  a.add([x]);b.add([y]);
  const left=a.export(),right=b.export();
  assert(!left.includes('my private note') && !left.includes(mobileKey));
  a.add(await a.readFile(right)); b.add(await b.readFile(left));
  assert.deepEqual(a.render([paper]),b.render([paper]));
  assert.deepEqual(await a.readFile(left),[]);
  assert.deepEqual(a.render([paper]).papers,[{...paper,note:'my private note',starred:true,revision:[x.id,y.id].sort()[1]}]);
  const before=a.render([paper]).papers[0];
  a.add([await edit(a,before,{note:'phone change'})]);
  b.add([await edit(b,before,{note:'web change'})]);
  a.add(await a.readFile(b.export())); b.add(await b.readFile(a.export()));
  assert.deepEqual(a.render([paper]),b.render([paper]));
  assert.equal(b.render([paper]).conflicts.length,1);
  await assert.rejects((await journal('cd'.repeat(32))).readFile(left));
  const tampered=JSON.parse(x.body);
  tampered.id='a'.repeat(32);
  await assert.rejects(a.unpack(JSON.stringify(tampered)));
});

test('new papers can be edited again and removed before any desktop starts',async()=>{
  const a=await journal(mobileKey);
  const add=await addition(paper,sync);
  a.add([await a.prepare([{...add,pdf:btoa('%PDF-fake'),text:'indexed'}])]);
  const added=a.render([]).papers[0];
  assert.equal(await added.pdf.text(),'%PDF-fake');
  a.add([await edit(a,added,{title:'updated'})]);
  assert.equal(a.render([]).papers[0].title,'updated');
  a.add([await a.prepare([change(a.render([]).papers[0],null)])]);
  assert.deepEqual(a.render([]).papers,[]);
});

test('Drive transport appends in the private folder and polls changes independently',async()=>{
  let body,name,reads=0,shared=false;
  const source=driveSource('test',Date.now()+60000,async (address,req)=>{
    const url=new URL(address);
    if (req.method==='POST') {
      const [,head,data]=(await req.body.text()).split('--'+req.body.type.split('boundary=')[1]);
      const meta=JSON.parse(head.split('\r\n\r\n')[1]);
      assert.deepEqual(meta.parents,['private']);
      name=meta.name; body=data.split('\r\n\r\n')[1].trim();
      return Response.json({id:'updated'});
    }
    if (url.pathname.endsWith('/private')) return Response.json({ownedByMe:true,shared,trashed:false});
    if (url.pathname.endsWith('/record')) { reads++; return new Response(body); }
    assert.match(url.searchParams.get('q'),/'private' in parents/);
    return Response.json({files:[{id:'record',name,ownedByMe:true,shared,parents:['private'],size:body.length}]});
  },{pinned:'private'});
  const a=await journal(mobileKey),b=await journal(mobileKey);
  await publish(source,'private',sync,a,[await edit(a,paper,{note:'independent change'})]);
  assert(name.startsWith('rh-mobile-') && !body.includes('independent change'));
  assert.equal(await pull(source,'private',b),1);
  assert.deepEqual(a.render([paper]),b.render([paper]));
  assert.equal(await pull(source,'private',b),0);
  assert.equal(reads,1);
  shared=true;
  await assert.rejects(pull(source,'private',b));
  await assert.rejects(source.write('private',sync,name,body));
  await assert.rejects(source.changes('wrong',a.tag));
});
