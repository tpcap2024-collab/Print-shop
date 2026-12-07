const $=byId;let qrUrl;
const match=/^#([a-f0-9]{12})\.([a-f0-9]{48})$/.exec(location.hash);
async function load(){const [,id,token]=match;const headers={'X-Order-Token':token},url='/api/track/'+id;
 $('reload').disabled=true;$('details').hidden=true;if(qrUrl){URL.revokeObjectURL(qrUrl);qrUrl=null;}
 try{const o=await api(url,undefined,headers);const d=$('details');d.replaceChildren(el('h2','#'+o.id),el('p',stateText[o.state]),itemsList(o.items));
 if(o.state==='pending')d.append(el('p','ยอดเบื้องต้น '+baht(o.estimate)+' · ยังไม่ต้องชำระ'));
 else d.append(el('p','ยอดที่ร้านยืนยัน '+baht(o.cents/100)));
 d.hidden=false;$('message').textContent='';
 if(o.state==='confirmed'){const r=await fetch(url+'/qr',{headers});if(!r.ok)throw Error('โหลด QR ไม่สำเร็จ กดอัปเดตสถานะอีกครั้ง');const blob=await r.blob();qrUrl=URL.createObjectURL(blob);const img=el('img');img.className='qr';img.src=qrUrl;img.alt='QR รับเงินของร้าน';const a=el('a','บันทึกรูป QR');a.className='action';a.href=qrUrl;a.download='payment-'+id+(blob.type==='image/png'?'.png':'.jpg');d.append(el('p','ตรวจชื่อผู้รับในแอปธนาคารและกรอกยอดตามที่ร้านยืนยัน ร้านจะตรวจยอดเงินเข้าก่อนเปลี่ยนสถานะ'),img,a);}
 }catch(e){$('message').textContent=e.message;}finally{$('reload').disabled=false;}}
if(match){$('reload').hidden=$('copyLink').hidden=$('linkNote').hidden=false;$('reload').addEventListener('click',load);$('copyLink').addEventListener('click',async()=>{try{await navigator.clipboard.writeText(location.href);$('message').textContent='คัดลอกลิงก์แล้ว';}catch{$('message').textContent='คัดลอกลิงก์จากแถบที่อยู่ของเบราว์เซอร์';}});load();}else{$('message').textContent='เปิดลิงก์ติดตามส่วนตัวที่ได้รับหลังส่งออเดอร์';}
api('/api/shop').then(s=>{if(s.line){$('line').href=s.line;$('line').hidden=false;}}).catch(()=>{});
