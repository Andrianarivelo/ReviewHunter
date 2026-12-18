import test from 'node:test';
import assert from 'node:assert/strict';
import {gzipSync} from 'node:zlib';
import {AccessLost, LibraryUnavailable, Unpaired, driveSource, manifest, paired, readPairing, validate, validClient, decode} from '../drive.js';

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

// ---- Pairing issued by the desktop app -------------------------------------------------
const grant = {v:1,client:'123-desk.apps.googleusercontent.com',secret:'desktop-secret',token:'1//refresh-token',folder:'private'};
// The desktop writes five comma-separated fields and leaves out the common client suffix.
const encode = ({v,client,secret,token,folder}) =>
  [v,client.replace('.apps.googleusercontent.com',''),secret,token,folder].map(encodeURIComponent).join(',').replaceAll('%2F','/');

test('a pairing code is accepted only when every field is well formed',()=>{
  assert.equal(encode(grant),'1,123-desk,desktop-secret,1//refresh-token,private');
  assert.deepEqual(readPairing(encode(grant)),grant);
  // A scanner or messenger that encodes the commas does not break the link.
  assert.deepEqual(readPairing(encode(grant).replaceAll(',','%2C')),grant);
  for (const change of [{v:2},{client:'evil.example.com'},{secret:''},{token:'has space in it'},{folder:"x' or name contains '"},{folder:''}])
    assert.equal(readPairing(encode({...grant,...change})),null);
  for (const code of ['','short',encode(grant)+',extra',encode(grant)+'<script>','1,123-desk,desktop-secret',
                      encode(grant).replace('1//','%E0%A4%A'),null,'x'.repeat(2000)])
    assert.equal(readPairing(code),null);
});

test('a paired session needs no sign-in, reads only its folder and renews access by itself',async()=>{
  let grants=0, rejected=false;
  const queries=[];
  const request=async (url,options)=>{
    if (url==='https://oauth2.googleapis.com/token') {
      grants++;
      assert.equal(options.method,'POST');
      assert.equal(options.credentials,'omit');
      assert.deepEqual(Object.fromEntries(options.body),{grant_type:'refresh_token',client_id:grant.client,
        client_secret:grant.secret,refresh_token:grant.token});
      return Response.json({access_token:'access-'+grants,expires_in:3600});
    }
    // The pairing itself never goes to Drive: only the short-lived access token does.
    assert.ok(!url.includes(grant.token) && !url.includes(grant.secret));
    assert.equal(options.headers.Authorization,'Bearer access-'+grants);
    if (!rejected) { rejected=true; return new Response(null,{status:401}); }
    const params=new URL(url).searchParams;
    if (params.get('alt')==='media') return new Response(gzip);
    queries.push(params.get('q'));
    return Response.json({files:[file]});
  };
  const source=await paired(grant,request);
  assert.equal(grants,1);
  assert.ok(source.renews);
  const [library]=await source.libraries();
  // The first Drive call was refused once: the session renewed and repeated it.
  assert.equal(grants,2);
  assert.ok(queries[0].includes("'private' in parents") && queries[0].includes(manifest));
  assert.equal((await library.read()).papers[0].title,'Sleep');
  source.close();
  await assert.rejects(source.libraries(),AccessLost);
  assert.equal(grants,2);
});

test('an expired token is renewed before use and a revoked pairing is reported as such',async()=>{
  const realNow=Date.now;
  let grants=0, revoked=false;
  const request=async url=>{
    if (url==='https://oauth2.googleapis.com/token') {
      if (revoked) return Response.json({error:'invalid_grant'},{status:400});
      return Response.json({access_token:'access-'+(++grants),expires_in:3600});
    }
    return Response.json({files:[file]});
  };
  const source=await paired(grant,request);
  try {
    Date.now=()=>realNow()+3590*1000;          // Ten seconds before expiry: renew first.
    await source.libraries();
    assert.equal(grants,2);
    Date.now=()=>realNow()+2*3600*1000;
    revoked=true;
    await assert.rejects(source.libraries(),Unpaired);
  } finally { Date.now=realNow; }
  await assert.rejects(paired(grant,request),Unpaired);
  await assert.rejects(paired(grant,async()=>{ throw new TypeError('offline'); }),/Could not reach Google/);
  await assert.rejects(paired(grant,async()=>new Response('busy',{status:503})),/could not renew/);
});

test('a paired library that is still uploading waits, and a removed folder ends the pairing',async()=>{
  const folders=[{id:'private',name:'ReviewHunter Web abcdef123456',ownedByMe:true,shared:false}];
  const request=(listing)=>async url=>{
    if (url==='https://oauth2.googleapis.com/token') return Response.json({access_token:'access',expires_in:3600});
    const q=new URL(url).searchParams.get('q');
    if (q.includes('name contains')) return Response.json({files:listing});
    if (q.includes("mimeType = 'application/pdf'")) return Response.json({files:[]});
    return Response.json({files:[]});
  };
  const waiting=await (await paired(grant,request(folders))).libraries().catch(e=>e);
  assert.ok(waiting instanceof LibraryUnavailable && !(waiting instanceof AccessLost));
  assert.equal(waiting.folder,'ReviewHunter Web abcdef123456');
  const other=[{...folders[0],id:'another'}];
  await assert.rejects((await paired(grant,request(other))).libraries(),Unpaired);
});
