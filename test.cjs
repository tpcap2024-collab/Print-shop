const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawn}=require('node:child_process'),{once}=require('node:events');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'print-shop-test-'));const password='local-test-only-'+require('node:crypto').randomBytes(12).toString('hex');let child;
const base='http://127.0.0.1:39147';
async function start(){child=spawn(process.execPath,['server.cjs'],{env:{...process.env,PORT:'39147',OWNER_PASSWORD:password,DATA_DIR:dir},stdio:'inherit'});for(let i=0;i<60;i++){try{if((await fetch(base+'/health')).ok)return;}catch{}await new Promise(r=>setTimeout(r,60));}throw Error('Server did not start');}
async function stop(){if(child&&child.exitCode===null&&child.signalCode===null){child.kill();await once(child,'exit');}}
async function req(p,status,data,headers={}){const r=await fetch(base+p,data===undefined?{headers}:{method:'POST',headers:{...headers,'Content-Type':'application/json','X-Shop-Request':'1'},body:JSON.stringify(data)});assert.equal(r.status,status,p);return r;}
(async()=>{try{await start();for(const p of ['/','/owner','/track','/app.js','/ui.js'])await req(p,200);
 await req('/api/owner/orders',401);await req('/api/login',401,{password:'wrong'});
 const login=await req('/api/login',200,{password}),owner={Cookie:login.headers.get('set-cookie').split(';')[0]};
 const items=[{service:1,option:'สี',qty:5,amount:0},{service:2,option:'หนา',qty:2}];await req('/api/orders',400,{items});
 const pdf=Buffer.from('%PDF-1.4\n% test fixture\n%%EOF');const o=await (await req('/api/orders',201,{items,file:{name:'test.pdf',data:pdf.toString('base64')}})).json();const a='/api/owner/orders/'+o.id,t='/api/track/'+o.id,track={'X-Order-Token':o.token};
 await req(t,404);await req(a+'/file',401,undefined,track);await req(t+'/qr',404,undefined,track);await req(a+'/paid',409,{},owner);await req(a+'/confirm',409,{cents:7200},owner);
 assert.equal((await (await req(t,200,undefined,track)).json()).estimate,70);
 assert.deepEqual(Buffer.from(await (await req(a+'/file',200,undefined,owner)).arrayBuffer()),pdf);
 const png={name:'fixture.png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uQAAAAASUVORK5CYII='};
 await req('/api/owner/settings',200,{line:'https://lin.ee/example',lineQR:png,payQR:png},owner);await req('/api/line-qr',200);await req(a+'/confirm',200,{cents:7200},owner);
 assert.equal((await (await req(t,200,undefined,track)).json()).cents,7200);await req(t+'/qr',200,undefined,track);await req(t+'/qr',404);await req(a+'/confirm',409,{cents:1},owner);
 await stop();await start();await req('/api/owner/orders',401,undefined,owner);await req(t+'/qr',200,undefined,track);
 const relog=await req('/api/login',200,{password}),newOwner={Cookie:relog.headers.get('set-cookie').split(';')[0]};await req(a+'/paid',200,{},newOwner);assert.equal((await (await req(t,200,undefined,track)).json()).state,'paid');await req(t+'/qr',404,undefined,track);await req('/api/owner/logout',200,{},newOwner);await req('/api/owner/orders',401,undefined,newOwner);console.log('PASS: upload, server pricing, private file, QR gating, restart persistence, payment and logout');
 }finally{await stop();fs.rmSync(dir,{recursive:true,force:true});}})().catch(e=>{console.error(e);process.exitCode=1;});
