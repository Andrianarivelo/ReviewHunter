// One temporary drive.file session, sent by the system browser to the named APK.
// Only the ephemeral public key goes to the website. The return intent contains
// ciphertext. The phone's non-extractable private key lives for this request only.
const curve={name:'ECDH',namedCurve:'P-256'};
const generate=()=>crypto.subtle.generateKey(curve,false,['deriveKey']);
const bytes=text=>Uint8Array.from(atob(text.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
const encode=data=>btoa(String.fromCharCode(...new Uint8Array(data))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
const publicPart=async pair=>encode(await crypto.subtle.exportKey('raw',pair.publicKey));
const params=iv=>({name:'AES-GCM',iv,additionalData:new TextEncoder().encode('ReviewHunter Android session v1')});
async function secret(pair,publicKey) {
  const other=await crypto.subtle.importKey('raw',bytes(publicKey),curve,false,[]);
  return crypto.subtle.deriveKey({name:'ECDH',public:other},pair.privateKey,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
}
async function digits(publicKey) {
  const hash=await crypto.subtle.digest('SHA-256',bytes(publicKey));
  return String(new DataView(hash).getUint32(0)%1000000).padStart(6,'0');
}
export async function phoneRequest() {
  let pair=await generate();
  const key=await publicPart(pair), deadline=Date.now()+600000;
  return {code:await digits(key),link:'https://andrianarivelo.com/ReviewHunter/#phone='+key,
    async accept(data) {
      try {
        if (!pair || Date.now()>deadline || !/^[\w-]{87}\.[\w-]{16}\.[\w-]{16,8192}$/.test(data)) throw Error();
        const [sender,iv,encrypted]=data.split('.');
        const shared=await secret(pair,sender);
        const plain=await crypto.subtle.decrypt(params(bytes(iv)),shared,bytes(encrypted));
        const {token,folder,expires,sent}=JSON.parse(new TextDecoder().decode(plain));
        if (!Number.isFinite(expires) || expires<=Date.now() || expires>Date.now()+3600000 ||
          !Number.isFinite(sent) || Math.abs(Date.now()-sent)>120000 ||
          typeof token!=='string' || !/^[\x21-\x7e]{8,4096}$/.test(token) ||
          typeof folder!=='string' || !/^[\w-]+$/.test(folder)) throw Error();
        pair=null;
        return {token,expires,folder};
      } catch { throw Error('This return link expired or belongs to a different request. Connect through the web app again.'); }
    }};
}

export async function phoneIntent(key,code,token,expires,folder) {
  if (!/^[\w-]{87}$/.test(key) || !/^\d{6}$/.test(code) || await digits(key)!==code)
    throw Error('Enter the six digits shown by ReviewHunter on this phone.');
  const pair=await generate();
  const shared=await secret(pair,key);
  const iv=crypto.getRandomValues(new Uint8Array(12)),sent=Date.now();
  const plain=new TextEncoder().encode(JSON.stringify({token,folder,sent,expires:Math.min(expires,sent+3600000)}));
  const encrypted=await crypto.subtle.encrypt(params(iv),shared,plain);
  const data=[await publicPart(pair),encode(iv),encode(encrypted)].join('.');
  return 'intent://web/'+data+'#Intent;scheme=reviewhunter;package=com.andrianarivelo.reviewhunter;end';
}
