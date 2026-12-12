const $=id=>document.getElementById(id);
let boxes=[],busy=false;
async function call(action,data={}){
 const r=await fetch('/visitor/'+action,{method:'POST',headers:{'X-Inbox':'1','Content-Type':'application/json'},body:JSON.stringify(data)});
 const json=await r.json().catch(()=>({error:'服务暂时不可用，请检查部署配置'}));
 if(!r.ok)throw Error(json.error||'请求失败');
 return json;
}
async function run(fn){
 if(busy)return;
 busy=true;$('status').textContent='';
 document.querySelectorAll('button,select').forEach(e=>e.disabled=true);
 try{await fn()}catch(e){$('status').textContent=e.message}
 finally{busy=false;document.querySelectorAll('button,select').forEach(e=>e.disabled=false)}
}
function show(data){
 boxes=data.boxes;
 $('boxes').replaceChildren(...boxes.map(b=>new Option(b.address,b.id)));
 return refresh();
}
async function refresh(){
 const id=$('boxes').value, b=boxes.find(x=>x.id==id), panel=$('messages');
 panel.replaceChildren();
 $('expiry').textContent=b?'有效期至 '+new Date(b.expires*1000).toLocaleString():'请新建邮箱';
 if(!b)return;
 const {messages}=await call('list',{id});
 if(!messages.length)panel.textContent='暂无邮件，收到邮件后请点击刷新。';
 for(const m of messages){
  const row=document.createElement('article'), title=document.createElement('button'), meta=document.createElement('small'), body=document.createElement('pre');
  title.textContent=m.subject||'无主题';
  meta.textContent=m.sender+' · '+m.received_at+' UTC'+(m.verification_code?' · 验证码 '+m.verification_code:'');
  body.hidden=true;
  title.onclick=()=>run(async()=>{
   if(body.hidden)body.textContent=(await call('read',{id,message:m.id})).text||'暂无文本内容';
   body.hidden=!body.hidden;
  });
  row.append(title,meta,body);panel.append(row);
 }
}
async function create(){await show(await call('create',{prefix:$('prefix').value.trim(),domain:$('domains').value}));$('prefix').value=''}
$('form').onsubmit=e=>{e.preventDefault();run(create)};
$('boxes').onchange=$('refresh').onclick=()=>run(refresh);
$('copy').onclick=()=>run(async()=>{if($('boxes').value){await navigator.clipboard.writeText($('boxes').selectedOptions[0].text);$('status').textContent='邮箱地址已复制'}});
$('remove').onclick=()=>run(async()=>{if($('boxes').value&&confirm('移除后将无法恢复访问，确定继续？'))await show(await call('remove',{id:$('boxes').value}))});
run(async()=>{
 const init=await call('init');
 $('domains').replaceChildren(...init.domains.map(d=>new Option('@'+d,d)));
 $('prefix').hidden=!init.custom;
 if(init.boxes.length)await show(init);else await create();
});
