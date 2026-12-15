(()=>{
  'use strict';
  const root=document.getElementById('vendor-root'); if(!root)return;
  const api='/admin/api/vendors', id=root.dataset.id, screen=root.dataset.screen, token=root.dataset.token;
  let refs={};
  const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  async function call(path='',opts={}) { const r=await fetch(api+path,{...opts,headers:{'X-CSRF-TOKEN':token,...(opts.body instanceof FormData?{}:{'Content-Type':'application/json'}),...(opts.headers||{})},body:opts.body&&!(opts.body instanceof FormData)&&typeof opts.body!=='string'?JSON.stringify(opts.body):opts.body});const j=await r.json();if(!r.ok||!j.success)throw Error(j.message||'Request failed');return j.data; }
  function toast(s){const e=document.getElementById('vendor-toast');e.textContent=s;e.classList.add('show');setTimeout(()=>e.classList.remove('show'),3000)}
  function btn(label,attr=''){return `<button class="vendor-btn" ${attr}>${esc(label)}</button>`}
  function table(rows,fields){return `<div class="vendor-card"><table class="vendor-table"><thead><tr>${fields.map(x=>`<th>${esc(x[1])}</th>`).join('')}</tr></thead><tbody>${rows.map(r=>`<tr>${fields.map(x=>`<td>${esc(r[x[0]]??'')}</td>`).join('')}</tr>`).join('')||`<tr><td colspan="${fields.length}">No records yet.</td></tr>`}</tbody></table></div>`}
  function form(title,fields,save){
    const m=document.getElementById('vendor-modal');m.hidden=false;
    m.innerHTML=`<div class="vendor-dialog"><h2>${esc(title)}</h2><form class="vendor-form">${fields.map(f=>`<label class="${f.wide?'wide':''}" ${f.otherFor?`hidden data-other-for="${esc(f.otherFor)}"`:''}>${esc(f.label)}${f.options?`<select name="${f.name}" ${f.required?'required':''} ${f.dependent?`data-dependent="${f.dependent}"`:''}><option value="">Select ${esc(f.label.toLowerCase())}</option>${f.options.map(v=>{const value=typeof v==='object'?v.value:v,label=typeof v==='object'?v.label:v;return `<option value="${esc(value)}" ${String(value)===String(f.value||'')?'selected':''}>${esc(label)}</option>`}).join('')}</select>`:`<${f.area?'textarea':'input'} name="${f.name}" ${f.type?`type="${f.type}"`:''} ${f.required?'required':''} value="${esc(f.value||'')}"></${f.area?'textarea':'input'}>`}</label>`).join('')}<div class="wide vendor-actions"><button class="vendor-btn">Save</button><button type="button" class="vendor-btn secondary" data-cancel>Cancel</button></div></form></div>`;
    m.querySelector('[data-cancel]').onclick=()=>m.hidden=true;
    const country=m.querySelector('[name="country"]'),state=m.querySelector('[name="state"]'),city=m.querySelector('[name="city"]');
    if(state)state.disabled=!country?.value;
    if(city)city.disabled=!country?.value||!state?.value;
    let locationRequest=0;
    const showOther=(name,show)=>{const field=m.querySelector(`[data-other-for="${name}"]`);if(field)field.hidden=!show};
    async function updateLocations(){
      if(!country)return;
      if(!country.value){
        if(state){state.innerHTML='<option value="">Select state / province</option><option value="__other">Other / enter below</option>';state.value='';state.disabled=true;showOther('state',false)}
        if(city){city.innerHTML='<option value="">Select city</option><option value="__other">Other / enter below</option>';city.value='';city.disabled=true;showOther('city',false)}
        return;
      }
      if(state)state.disabled=false;
      if(city)city.disabled=true;
      const request=++locationRequest,oldState=state?.value||'',oldCity=city?.value||'',countryValue=country.value;
      try{
        const loc=await call(`/locations?country=${encodeURIComponent(countryValue)}&state=${encodeURIComponent(oldState==='__other'?'':oldState)}`);
        if(request!==locationRequest||country.value!==countryValue)return;
        if(state){
          state.innerHTML='<option value="">Select state / province</option>'+loc.states.map(x=>`<option value="${esc(x)}">${esc(x)}</option>`).join('')+'<option value="__other">Other / enter below</option>';
          state.value=oldState&&loc.states.includes(oldState)?oldState:oldState?'__other':loc.states.length?'':'__other';
          showOther('state',state.value==='__other');
        }
        if(city){
          const canChooseCity=Boolean(state?.value);
          city.innerHTML='<option value="">Select city</option>'+loc.cities.map(x=>`<option value="${esc(x)}">${esc(x)}</option>`).join('')+'<option value="__other">Other / enter below</option>';
          city.disabled=!canChooseCity;
          city.value=oldCity&&loc.cities.includes(oldCity)?oldCity:oldCity?'__other':canChooseCity&&!loc.cities.length?'__other':'';
          showOther('city',city.value==='__other');
        }
      }catch(e){toast(e.message)}
    }
    country?.addEventListener('change',()=>{
      if(state){state.innerHTML='<option value="">Select state / province</option><option value="__other">Other / enter below</option>';state.value=''}
      if(city){city.innerHTML='<option value="">Select city</option><option value="__other">Other / enter below</option>';city.value=''}
      if(state)state.disabled=!country.value;
      if(city)city.disabled=true;
      showOther('state',false);
      showOther('city',false);
      const stateOther=m.querySelector('[name="state_other"]'),cityOther=m.querySelector('[name="city_other"]');
      if(stateOther)stateOther.value='';
      if(cityOther)cityOther.value='';
      updateLocations();
    });
    state?.addEventListener('change',()=>{
      if(city){city.innerHTML='<option value="">Select city</option><option value="__other">Other / enter below</option>';city.value=''}
      if(city)city.disabled=!state.value;
      showOther('state',state.value==='__other');
      showOther('city',false);
      const cityOther=m.querySelector('[name="city_other"]');if(cityOther)cityOther.value='';
      updateLocations();
    });
    city?.addEventListener('change',()=>showOther('city',city.value==='__other'));
    if(country&&fields.some(x=>x.name==='country'))updateLocations();
    m.querySelector('form').onsubmit=async e=>{e.preventDefault();const d=Object.fromEntries(new FormData(e.target));if(d.state==='__other')d.state=d.state_other;if(d.city==='__other')d.city=d.city_other;try{await save(d);m.hidden=true;toast('Saved');await render()}catch(x){toast(x.message)}};}
  const vendorFields=(v={})=>[{name:'name',label:'Company name',required:true,value:v.name},{name:'legal_name',label:'Legal name',value:v.legal_name},{name:'vendor_type',label:'Type',options:['Service Provider','Supplier','Both'],value:v.vendor_type||'Service Provider'},{name:'category',label:'Category',options:refs.categories||[],value:v.category},{name:'registration_no',label:'Registration number',value:v.registration_no},{name:'tax_no',label:'Tax number',value:v.tax_no},{name:'country',label:'Country',options:refs.countries.map(x=>({value:x.name,label:x.iso2?`${x.name} (${x.iso2})`:x.name})),value:v.country},{name:'state',label:'State / Province',options:[...(v.state?[{value:v.state,label:v.state}]:[]),{value:'__other',label:'Other / enter below'}],value:v.state||''},{name:'state_other',label:'State / Province (if not listed)',otherFor:'state',value:v.state||''},{name:'city',label:'City',options:[...(v.city?[{value:v.city,label:v.city}]:[]),{value:'__other',label:'Other / enter below'}],value:v.city||''},{name:'city_other',label:'City (if not listed)',otherFor:'city',value:v.city||''},{name:'address',label:'Address',area:true,wide:true,value:v.address},{name:'contact',label:'Primary contact',value:v.contact},{name:'primary_email',label:'Email',type:'email',value:v.primary_email},{name:'phone',label:'Phone',value:v.phone},{name:'website',label:'Website',value:v.website},{name:'description',label:'Description',area:true,wide:true,value:v.description}];
  async function list(){
    const [data,dash]=await Promise.all([call('?per_page=100'),call('/dashboard')]);
    document.getElementById('vendor-actions').innerHTML=btn('Add Vendor','id="add-vendor"')+btn('Add Category','id="add-category"');
    root.innerHTML=`<div class="vendor-grid">${[['Vendors',dash.vendors],['Pending Verification',dash.pending],['Active Contracts',dash.contracts],['Expiring in 60 days',dash.expiring.length]].map(x=>`<div class="vendor-card"><b>${x[1]}</b><div>${x[0]}</div></div>`).join('')}</div><div class="vendor-toolbar"><input id="search" placeholder="Search name, ID, email, city"><select id="status"><option value="">All statuses</option>${['Draft','Pending Verification','Under Review','Additional Information Required','Approved','Active','Temporarily Inactive','Suspended','Rejected','Terminated'].map(x=>`<option>${x}</option>`).join('')}</select><select id="category"><option value="">All categories</option>${refs.categories.map(x=>`<option>${esc(x)}</option>`).join('')}</select></div>${table(data.rows.map(v=>({...v,company:`<a href="/admin/vendors/vendor-directory/${v.id}">${esc(v.name)}</a>`,location:[v.city,v.country].filter(Boolean).join(', '),contact_line:[v.contact,v.primary_email].filter(Boolean).join(' · ')})),[['code','Vendor ID'],['company','Company'],['vendor_type','Type'],['category','Category'],['location','Location'],['contact_line','Contact'],['status','Status'],['active_contracts','Contracts']])}`;
    root.querySelectorAll('tbody tr').forEach((tr,i)=>{const name=data.rows[i]?.name;if(name){const cell=tr.children[1];cell.innerHTML=`<a href="/admin/vendors/vendor-directory/${data.rows[i].id}">${esc(name)}</a>`;}});
    const filter=()=>root.querySelectorAll('tbody tr').forEach(tr=>tr.hidden=!(tr.innerText.toLowerCase().includes(root.querySelector('#search').value.toLowerCase())&&(!root.querySelector('#status').value||tr.innerText.includes(root.querySelector('#status').value))&&(!root.querySelector('#category').value||tr.innerText.includes(root.querySelector('#category').value))));
    root.querySelector('#search').oninput=filter;root.querySelector('#status').onchange=filter;root.querySelector('#category').onchange=filter;
    document.getElementById('add-vendor').onclick=()=>form('Register Vendor',vendorFields(),d=>call('',{method:'POST',body:d}));
    document.getElementById('add-category').onclick=()=>form('Configure Vendor Category',[{name:'name',label:'Category name',required:true}],d=>call('/categories',{method:'POST',body:d}));
  }
  async function detail(){
    const v=await call('/'+id);document.getElementById('vendor-actions').innerHTML=btn('Edit','id="edit-vendor"')+btn('Submit for verification','data-status="Pending Verification"')+btn('Start review','data-status="Under Review"')+btn('Approve','data-status="Approved"')+btn('Activate','data-status="Active"')+btn('Suspend','data-status="Suspended"')+btn('Reject','data-status="Rejected"');
    root.innerHTML=`<div class="vendor-tabs">${['Overview','Contacts','Products & Services','Branches','Documents','Verification History','Contracts','Performance','Purchase & Service Orders','Invoices & Payments','Activity'].map(x=>`<button data-tab="${x}">${x}</button>`).join('')}</div><div id="panel"></div>`;
    document.getElementById('edit-vendor').onclick=()=>form('Edit Vendor',vendorFields(v),d=>call('/'+id,{method:'PUT',body:d}));
    document.getElementById('vendor-actions').querySelectorAll('[data-status]').forEach(x=>x.onclick=async()=>{let reason=null;if(['Rejected','Suspended'].includes(x.dataset.status)){reason=prompt('Reason');if(!reason)return}try{await call('/'+id+'/status',{method:'POST',body:{status:x.dataset.status,reason}});toast('Status updated');await render()}catch(e){toast(e.message)}});
    const panel=root.querySelector('#panel');
    async function show(tab){
      if(tab==='Overview')panel.innerHTML=`<div class="vendor-card vendor-grid">${Object.entries({ID:v.code,Company:v.name,Legal:v.legal_name,Type:v.vendor_type,Category:v.category,Status:v.status,Registration:v.registration_no,Tax:v.tax_no,Location:[v.city,v.state,v.country].filter(Boolean).join(', '),Contact:v.contact,Email:v.primary_email,Phone:v.phone,Website:v.website,Address:v.address}).map(([k,x])=>`<div><small>${k}</small><div>${esc(x||'—')}</div></div>`).join('')}</div>`;
      else if(tab==='Contacts'){panel.innerHTML=btn('Add Contact','id="add-contact"')+table(v.contacts,[['name','Name'],['designation','Designation'],['email','Email'],['phone','Phone']]);panel.querySelector('#add-contact').onclick=()=>form('Contact Person',[{name:'name',label:'Name',required:true},{name:'designation',label:'Designation'},{name:'email',label:'Email'},{name:'phone',label:'Phone'},{name:'is_primary',label:'Primary contact',options:['false','true']}],d=>call(`/${id}/contacts`,{method:'POST',body:d}));}
      else if(tab==='Products & Services'){panel.innerHTML=btn('Add Product or Service','id="add-catalog"')+table(v.catalog,[['kind','Type'],['name','Name'],['category','Category'],['details','Details']]);panel.querySelector('#add-catalog').onclick=()=>form('Product or Service',[{name:'kind',label:'Type',options:['Product','Service']},{name:'name',label:'Name',required:true},{name:'category',label:'Category'},{name:'details',label:'Details',area:true,wide:true}],d=>call(`/${id}/catalog`,{method:'POST',body:d}));}
      else if(tab==='Branches'){panel.innerHTML=btn('Assign Branch','id="assign-branch"')+table(v.branches,[['name','Branch'],['status','Status']]);panel.querySelector('#assign-branch').onclick=()=>form('Assign Branch',[{name:'branch_id',label:'Branch ID',type:'number',required:true}],d=>call(`/${id}/branches`,{method:'POST',body:d}));}
      else if(tab==='Documents'){panel.innerHTML=`<form id="upload" class="vendor-toolbar"><input name="title" placeholder="Document title"><input name="document_type" placeholder="Document type" required><input name="file" type="file" required><button class="vendor-btn">Upload</button></form>${table(v.documents,[['id','ID'],['title','Document'],['document_type','Type'],['status','Status'],['expires_on','Expires']])}`;panel.querySelector('#upload').onsubmit=async e=>{e.preventDefault();try{await call(`/${id}/documents`,{method:'POST',body:new FormData(e.target)});toast('Uploaded');await render()}catch(x){toast(x.message)}};v.documents.forEach((doc,i)=>{if(doc.status!=='Pending')return;const tr=panel.querySelectorAll('tbody tr')[i],td=document.createElement('td');td.innerHTML=`<button class="vendor-btn" data-verify="${doc.id}">Verify</button><button class="vendor-btn secondary" data-reject-doc="${doc.id}">Reject</button>`;tr?.appendChild(td)});panel.querySelectorAll('[data-verify],[data-reject-doc]').forEach(x=>x.onclick=async()=>{const status=x.dataset.verify?'Verified':'Rejected',reason=status==='Rejected'?prompt('Reason for rejection'):'';if(status==='Rejected'&&!reason)return;try{await call(`/documents/${x.dataset.verify||x.dataset.rejectDoc}/verify`,{method:'PUT',body:{status,reason}});toast('Document updated');await render()}catch(e){toast(e.message)}});}
      else if(tab==='Verification History'){const h=await call(`/${id}/history`);panel.innerHTML=table(h.status,[['from_status','From'],['to_status','To'],['reason','Reason'],['created_at','Date']]);}
      else if(tab==='Contracts'){panel.innerHTML=btn('New Contract','id="add-contract"')+table(v.contracts,[['contract_no','Contract ID'],['title','Title'],['contract_type','Type'],['starts_on','Start'],['ends_on','End'],['status','Status']]);panel.querySelector('#add-contract').onclick=()=>contractForm();}
      else if(tab==='Performance'){panel.innerHTML=btn('Record Review','id="add-review"')+table(v.reviews,[['period_start','From'],['period_end','To'],['overall_score','Score'],['rating','Rating'],['source','Source'],['remarks','Remarks']]);panel.querySelector('#add-review').onclick=()=>reviewForm();}
      else if(tab==='Purchase & Service Orders'){panel.innerHTML=btn('Create Service Request','id="add-request"')+table(v.requests,[['request_no','Request'],['category','Category'],['description','Description'],['status','Status'],['created_at','Created']]);panel.querySelector('#add-request').onclick=()=>form('Service Request',[{name:'category',label:'Service category',required:true},{name:'description',label:'Description',area:true,wide:true}],d=>call(`/${id}/service-requests`,{method:'POST',body:d}));}
      else if(tab==='Invoices & Payments')panel.innerHTML=`<p>Recorded vehicle expenses linked to this vendor. Payments remain in the existing finance workflow.</p>${table(v.expenses,[['number','Expense'],['category','Category'],['expense_date','Date'],['amount','Amount'],['reference','Reference'],['description','Description']])}`;
      else {const h=await call(`/${id}/history`);panel.innerHTML=table(h.audit,[['entity_type','Type'],['action','Action'],['created_at','Date']]);}
    }
    root.querySelectorAll('[data-tab]').forEach(x=>x.onclick=()=>show(x.dataset.tab));show('Overview');
    function contractForm(){form('New Contract',[{name:'title',label:'Title',required:true},{name:'contract_type',label:'Type',options:refs.contract_types},{name:'starts_on',label:'Start date',type:'date',required:true},{name:'ends_on',label:'End date',type:'date',required:true},{name:'renewal_date',label:'Renewal date',type:'date'},{name:'value',label:'Value',type:'number'},{name:'currency',label:'Currency',value:'XAF'},{name:'payment_terms',label:'Payment terms'}],d=>call(`/${id}/contracts`,{method:'POST',body:d}));}
    function reviewForm(){form('Performance Review',[{name:'period_start',label:'Period start',type:'date',required:true},{name:'period_end',label:'Period end',type:'date',required:true},...['quality_score','delivery_score','sla_score','response_score','issue_resolution_score','cost_score'].map(name=>({name,label:name.replaceAll('_',' '),type:'number',required:true})),{name:'remarks',label:'Remarks',area:true,wide:true}],d=>call(`/${id}/reviews`,{method:'POST',body:d}));}
  }
  async function contracts(){
    const [cs,dash]=await Promise.all([call('/contracts'),call('/dashboard')]);
    root.innerHTML=`<div class="vendor-grid"><div class="vendor-card"><b>${dash.contracts}</b><div>Active contracts</div></div><div class="vendor-card"><b>${dash.expiring.length}</b><div>Expiring soon</div></div></div><div class="vendor-actions">${btn('New Contract','id="new-contract"')}</div>${table(cs,[['contract_no','Contract'],['vendor_name','Vendor'],['title','Title'],['contract_type','Type'],['starts_on','Start'],['ends_on','End'],['value','Value'],['currency','Currency'],['status','Status']])}`;
    root.querySelector('#new-contract').onclick=()=>form('New Contract',[{name:'vendor_id',label:'Vendor ID',type:'number',required:true},{name:'title',label:'Title',required:true},{name:'contract_type',label:'Type',options:refs.contract_types},{name:'starts_on',label:'Start date',type:'date',required:true},{name:'ends_on',label:'End date',type:'date',required:true},{name:'renewal_date',label:'Renewal date',type:'date'},{name:'value',label:'Value',type:'number'},{name:'currency',label:'Currency',value:'XAF'},{name:'payment_terms',label:'Payment terms'}],async d=>call(`/${d.vendor_id}/contracts`,{method:'POST',body:d}));
    cs.forEach((c,i)=>{const tr=root.querySelectorAll('tbody tr')[i];if(!tr)return;const td=document.createElement('td');td.innerHTML=`<div class="vendor-actions">${c.status==='Draft'?btn('Submit','data-submit="'+c.id+'"'):''}${c.status==='Pending Approval'?btn('Approve','data-approve="'+c.id+'"'):''}${['Active','Suspended'].includes(c.status)?btn('Renew','data-renew="'+c.id+'"'):''}<button class="vendor-btn secondary" data-sla="${c.id}">SLA</button></div>`;tr.appendChild(td);});
    root.querySelectorAll('[data-submit],[data-approve]').forEach(x=>x.onclick=async()=>{try{const action=x.dataset.submit?'submit':'approve',cid=x.dataset.submit||x.dataset.approve;await call(`/contracts/${cid}/${action}`,{method:'POST',body:{}});toast('Contract status updated');await render()}catch(e){toast(e.message)}});
    root.querySelectorAll('[data-renew]').forEach(x=>x.onclick=()=>{const c=cs.find(y=>y.id==x.dataset.renew);form('Renew Contract',[{name:'title',label:'Title',value:c.title+' renewal',required:true},{name:'contract_type',label:'Type',options:refs.contract_types},{name:'starts_on',label:'Start date',type:'date',required:true},{name:'ends_on',label:'End date',type:'date',required:true},{name:'renewal_date',label:'Renewal date',type:'date'},{name:'value',label:'Value',type:'number',value:c.value},{name:'currency',label:'Currency',value:c.currency},{name:'payment_terms',label:'Payment terms',value:c.payment_terms||''}],d=>call(`/contracts/${c.id}/renew`,{method:'POST',body:d}))});
    root.querySelectorAll('[data-sla]').forEach(x=>x.onclick=()=>form('Configure SLA',[{name:'service_category',label:'Service category',required:true},{name:'response_minutes',label:'Response time (minutes)',type:'number'},{name:'resolution_minutes',label:'Resolution time (minutes)',type:'number'},{name:'delivery_hours',label:'Delivery time (hours)',type:'number'},{name:'availability_pct',label:'Availability %',type:'number'},{name:'quality_standard',label:'Quality standard',area:true,wide:true},{name:'penalty_conditions',label:'Penalty conditions',area:true,wide:true},{name:'review_frequency',label:'Review frequency'}],d=>call(`/contracts/${x.dataset.sla}/slas`,{method:'POST',body:d})));
  }
  async function render(){try{refs=await call('/reference');if(id)await detail();else if(screen==='agent-contracts')await contracts();else await list()}catch(e){root.innerHTML=`<div class="vendor-card">${esc(e.message)}</div>`}}
  render();
})();
