import test from 'node:test';
import assert from 'node:assert/strict';
import {gzipSync} from 'node:zlib';
import {AccessLost, LibraryUnavailable, driveSource, manifest, validate, validClient, decode} from '../drive.js';

const pdf = 'c'.repeat(64)+'.pdf';
const paper = {id:7,title:'Sleep',abstract:'Study',journal:'Test',year:2025,doi:'',fulltext:'Results',
  keywords:['memory'],authors:['A Lee'],collections:['Home'],pdfs:[pdf]};
const data = {format:1,papers:[paper]};
const wire = {...data,papers:[{...paper,revision:'b'.repeat(64),note:''}],
  sync:{mode:'api',key:'a'.repeat(64),inbox:'ReviewHunter Inbox 123456789012',receipts:{}}};
const gzip = gzipSync(JSON.stringify(wire));
const file = {parents:['private'],ownedByMe:true,shared:false,id:'book',version:'18',modifiedTime:'2026-03-01'};

test('decode accepts desktop schema only, strips unrelated fields and rejects unsafe identifiers',async()=>{
  assert.equal((await decode(new Response(gzip).body)).papers[0].id,7);
  assert.throws(()=>validate({format:2,papers:[]}));
  assert.throws(()=>validate({...data,papers:[paper,paper]}));
  for (const change of [{id:'<img>'},{pdfs:['../token.json']},{authors:[{}]},{year:'invalid'}])
    assert.throws(()=>validate({...data,papers:[{...paper,...change}]}));
  const result = validate({...data,papers:[{...paper,note:'secret',unknown:true}]})[0];
  assert.equal(result.note,'');
  assert.equal(result.unknown,undefined);
  await assert.rejects(decode(new Response('bad').body));
  assert.ok(validClient('123-web.apps.googleusercontent.com'));
  assert.ok(!validClient('123-web.apps.googleusercontent.com.evil'));
});

test('read-only Drive calls use bearer headers, private files and the selected parent',async()=>{
  const calls = [];
  const drive = driveSource('fake-token',Date.now()+60000,async (url,opts)=>{
    calls.push(url);
    assert.ok(!url.includes('fake-token'));
    assert.equal(opts.headers.Authorization,'Bearer fake-token');
    assert.equal(opts.cache,'no-store');
    assert.equal(opts.credentials,'omit');
    assert.equal(opts.method,undefined);
    const params = new URL(url).searchParams;
    if (params.get('alt')==='media') return new Response(gzip);
    const query = params.get('q');
    if (query.includes(pdf)) {
      assert.ok(query.includes("'private' in parents"));
      return Response.json({files:[{...file,id:'pdf-id'}]});
    }
    assert.ok(query.includes(manifest));
    if (!params.get('pageToken')) return Response.json({files:[{...file,shared:true}],nextPageToken:'next'});
    return Response.json({files:[file,{...file,ownedByMe:false}]});
  });
  const result = await drive.libraries();
  assert.equal(result.length,1);
  assert.equal((await result[0].read()).papers[0].title,'Sleep');
  assert.equal(await drive.pdf('private',pdf),'https://drive.google.com/file/d/pdf-id/view');
  await assert.rejects(drive.pdf("bad'",pdf));
  await assert.rejects(drive.pdf('private','token.json'));
  assert.equal(calls.length,4);
  drive.close();
});

test('a missing or shared library is distinct from expired Drive access',async()=>{
  for (const response of [Response.json({files:[]}),Response.json({files:[{...file,shared:true}]})]) {
    const source=driveSource('fake',Date.now()+60000,async()=>response.clone());
    await assert.rejects(source.libraries(),LibraryUnavailable);
  }
  await assert.rejects(driveSource('fake',Date.now()+60000,async()=>new Response(null,{status:401})).libraries(),AccessLost);
  await assert.rejects(driveSource('fake',0).libraries(),AccessLost);
});

test('folder mode sends changes to a private, app-created inbox in My Drive',async()=>{
  let posts=0;
  const source=driveSource('fake',Date.now()+60000,async (url,options)=>{
    if (options.method==='POST') {
      posts++;
      if (url.includes('/upload/')) {
        const multipart=await options.body.text();
        assert.match(multipart,/"parents":\["new-inbox"\]/);
        assert.match(multipart,/signed-change/);
        return Response.json({id:'edit'});
      }
      assert.equal(JSON.parse(options.body).name,wire.sync.inbox);
      return Response.json({id:'new-inbox'});
    }
    if (url.includes('new-inbox')) return Response.json({ownedByMe:true,shared:false,trashed:false});
    assert.ok(new URL(url).searchParams.get('q').includes("'root' in parents"));
    return Response.json({files:[]});
  });
  const name='rh-edit-'+'a'.repeat(32)+'.json';
  await source.write('parent',{...wire.sync,mode:'folder'},name,'signed-change');
  assert.equal(posts,2);
  await assert.rejects(source.write('parent',wire.sync,'token.json','bad'));
  assert.equal(posts,2);
});
