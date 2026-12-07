async function api(url,data,headers={}){const r=await fetch(url,data===undefined?{headers}:{method:'POST',headers:{...headers,'Content-Type':'application/json','X-Shop-Request':'1'},body:JSON.stringify(data)});const b=await r.json();if(!r.ok)throw Object.assign(Error(b.error||'ระบบขัดข้อง'),{status:r.status});return b;}
async function fileData(file,mb){if(!file)return null;if(file.size>mb*1024*1024)throw Error('ไฟล์ต้องไม่เกิน '+mb+' MB');return new Promise((ok,no)=>{const reader=new FileReader();reader.onload=()=>ok({name:file.name,data:String(reader.result).split(',')[1]});reader.onerror=()=>no(Error('อ่านไฟล์ไม่สำเร็จ'));reader.readAsDataURL(file);});}
const stateText={pending:'รอร้านยืนยัน',confirmed:'รอชำระเงิน',paid:'ชำระแล้ว'};
const baht=n=>new Intl.NumberFormat('th-TH',{style:'currency',currency:'THB'}).format(n);
const byId=id=>document.getElementById(id);
function el(tag,text){const e=document.createElement(tag);if(text)e.textContent=text;return e;}
function itemsList(items){const list=el('ul');for(const i of items)list.append(el('li',`${i.label} A4 / ${i.option} / ${i.qty} ${i.service===2?'แผ่น':'หน้า'} / ${baht(i.amount)}${i.note?' / '+i.note:''}`));return list;}
