const $=byId;let page=1;
function message(t){$('msg').textContent=t;}
function error(e){message(e.message);if(e.status===401){$('dashboard').hidden=true;$('login').hidden=false;}}
async function settings(){const s=await api('/api/owner/settings');$('line').value=s.line;$('qrState').textContent='QR LINE: '+(s.lineQR?'ตั้งแล้ว':'ยังไม่ได้ตั้ง')+' | QR รับเงิน: '+(s.payQR?'ตั้งแล้ว':'ยังไม่ได้ตั้ง');}
async function load(){const {orders}=await api('/api/owner/orders?page='+page);$('orders').replaceChildren();$('prev').disabled=page===1;$('next').disabled=orders.length<=25;if(!orders.length)$('orders').append(el('p','ยังไม่มีออเดอร์ในหน้านี้'));
 for(const o of orders.slice(0,25)){
 const box=el('article');box.append(el('h3','#'+o.id),el('p',stateText[o.state]+' · '+new Date(o.created).toLocaleString('th-TH',{timeZone:'Asia/Bangkok'})),itemsList(o.items),el('p','ยอดเบื้องต้น '+baht(o.estimate)));
 const url='/api/owner/orders/'+o.id;
 if(o.fileName){const a=el('a','ดาวน์โหลดไฟล์: '+o.fileName);a.href=url+'/file';box.append(a);}
 if(o.state==='pending'){
 const f=el('form'),label=el('label','ยอดที่ยืนยัน (บาท)'),input=el('input'),b=el('button','ยืนยันยอดและแสดง QR');input.id='amount-'+o.id;label.htmlFor=input.id;input.type='number';input.step='.01';input.min='.01';input.max='10000000';input.required=true;input.value=o.estimate;f.append(label,input,b);box.append(f);
 f.addEventListener('submit',async e=>{e.preventDefault();const cents=Math.round(input.valueAsNumber*100);if(!confirm('ยืนยันยอด '+baht(cents/100)+' สำหรับ #'+o.id+'?'))return;b.disabled=true;try{await api(url+'/confirm',{cents});await load();message('ยืนยันยอด #'+o.id+' แล้ว');}catch(e){error(e);b.disabled=false;}});
 }else{box.append(el('p','ยอดยืนยัน '+baht(o.cents/100)));if(o.state==='confirmed'){const b=el('button','บันทึกว่าชำระแล้ว');b.type='button';box.append(b);b.addEventListener('click',async()=>{if(!confirm('ตรวจยอดเงินเข้าบัญชีแล้วใช่ไหม?'))return;b.disabled=true;try{await api(url+'/paid',{});await load();message('บันทึกการชำระ #'+o.id+' แล้ว');}catch(e){error(e);b.disabled=false;}});}}
 $('orders').append(box);
 }}
async function start(){await settings();await load();$('login').hidden=true;$('dashboard').hidden=false;}
$('login').addEventListener('submit',async e=>{e.preventDefault();const b=e.submitter;b.disabled=true;try{await api('/api/login',{password:$('password').value});$('password').value='';await start();message('');}catch(e){error(e);}finally{b.disabled=false;}});
$('settings').addEventListener('submit',async e=>{e.preventDefault();const b=e.submitter;b.disabled=true;try{await api('/api/owner/settings',{line:$('line').value,lineQR:await fileData($('lineQR').files[0],2),payQR:await fileData($('payQR').files[0],2)});$('lineQR').value=$('payQR').value='';await settings();message('บันทึกการตั้งค่าแล้ว');}catch(e){error(e);}finally{b.disabled=false;}});
$('logout').addEventListener('click',async()=>{try{await api('/api/owner/logout',{});location.reload();}catch(e){error(e);}});
$('refresh').addEventListener('click',()=>{page=1;load().catch(error);});$('prev').addEventListener('click',()=>{page=Math.max(1,page-1);load().catch(error);});$('next').addEventListener('click',()=>{page++;load().catch(error);});
start().catch(e=>{if(e.status===401)$('login').hidden=false;else error(e);});
