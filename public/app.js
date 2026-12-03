const $=id=>document.getElementById(id);
let state={paused:true,schedules:[],runs:[],drafts:[],followups:[],quiet:{start:'22:30',end:'05:00'}};
let busy=false;
const dayNames={'0,1,2,3,4':'Weekdays','0,1,2,3,4,5,6':'Every day','5,6':'Weekends'};
function el(tag, cls, text) { const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e; }
function error(message) {$('error').hidden=!message;$('error').textContent=message||'';}
async function api(path,data) {
 const r=await fetch('/api/'+path,data===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-Alarm-UI':'1'},body:JSON.stringify(data)});
 if(r.status===401)throw Error('Your login is required. Reload this page to sign in.');
 const body=await r.json();if(!r.ok)throw Error(body.error||'Request failed.');return body;
}
async function refresh() { state=await api('state');render(); }
async function change(path,data) {
 if(busy)return;busy=true;error('');
 try {await api(path,data);await refresh();} catch(e){error(e.message);} finally{busy=false;}
}
function confirmAction(title,note,yes='Confirm') {
 $('confirm-title').textContent=title;$('confirm-note').textContent=note;$('confirm-yes').textContent=yes;
 return new Promise(resolve=>{
  const end=value=>{$('confirm').close();resolve(value);};
  $('confirm-yes').onclick=()=>end(true);$('confirm-no').onclick=()=>end(false);
  $('confirm').oncancel=()=>resolve(false);$('confirm').showModal();
 });
}
const FIELDS=['id','label','at','days','message','repeats','snooze_minutes','if_unacknowledged','retry_minutes','max_retries'];
const NUMS=['repeats','snooze_minutes','retry_minutes','max_retries'];
const t12=at=>{const [h,m]=at.split(':').map(Number);return `${h%12||12}:${String(m).padStart(2,'0')} ${h<12?'AM':'PM'}`;};
const longDate=d=>new Date(d+'T12:00:00Z').toLocaleDateString('en-US',{timeZone:'UTC',weekday:'long',month:'long',day:'numeric',year:'numeric'});
const shortDate=d=>new Date(d+'T12:00:00Z').toLocaleDateString('en-US',{timeZone:'UTC',weekday:'short',month:'short',day:'numeric'});
const et=iso=>new Date(iso).toLocaleString('en-US',{timeZone:'America/New_York',weekday:'short',month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
const quiet=at=>at>=state.quiet.start||at<state.quiet.end;
function until(iso){const m=Math.round((Date.parse(iso)-Date.now())/60000);if(m<=0)return 'time has passed';const d=Math.floor(m/1440),h=Math.floor(m%1440/60),mm=m%60;return 'in '+[d&&d+' d',h&&h+' h',(!d&&mm)&&mm+' min'].filter(Boolean).join(' ');}
const mode=s=>s.until_ack?'keep_calling':s.retry_minutes?'retry':'none';
function extras(s){
 const parts=[`Message plays ${s.repeats}×`];
 parts.push(s.snooze_minutes?`press 2 snoozes ${s.snooze_minutes} min (once)`:'no snooze');
 const m=s.if_unacknowledged||mode(s), every=s.retry_every_minutes||s.retry_minutes;
 parts.push(m==='keep_calling'?`if you don't press 1, calls again every ${every} min until you do (stops at quiet hours or after 2 h)`:m==='retry'?`if you don't press 1, calls again every ${every} min up to ${s.max_retries}×`:'no repeat calls');
 if(s.late_ok||s.allow_quiet_hours)parts.push('ALLOWED during quiet hours');
 return parts.join(' · ');
}
function spokenText(s){
 const m=s.if_unacknowledged||mode(s),upd=' Press 3 to leave a spoken update.';
 if(!s.snooze_minutes&&m==='none')return s.message+upd;
 if(s.snooze_minutes)return s.message+` Press 1 if you're up. Press 2 to snooze for ${s.snooze_minutes} minutes.`+upd;
 return s.message+(m==='keep_calling'?" Press 1 when you're getting out of bed. I'll keep calling until you do.":' Press 1 to confirm.')+upd;
}
function readiness(){
 if(!state.callingConnected)return 'Calling is not connected: approved calls would be saved but cannot ring.';
 if(state.paused)return 'Master pause is ON: approved calls are saved but will not ring until you resume calling.';
 return 'Calling is on: approved calls will ring at the times shown.';
}
const STATUS={pending:'Waiting for your OK',approving:'Approving…',approved:'Approved',rejected:'Rejected',expired:'Expired'};
function renderDrafts(){
 $('drafts').replaceChildren();$('decided').replaceChildren();
 // Only drafts waiting for a decision stay at the top; decided ones go in a collapsed drawer.
 const decided=state.drafts.filter(d=>d.status!=='pending'&&d.status!=='approving');
 $('decided-drawer').hidden=!decided.length;$('decided-summary').textContent=`Decided proposals (${decided.length})`;
 for(const d of decided){
  const row=el('div','past-row');const info=el('div');
  info.append(el('strong','',d.title),el('div','muted',`${STATUS[d.status]||d.status}${d.decided_at?' '+et(d.decided_at)+' ET':''} · ${d.via==='paste'?'pasted by you':'sent by Instinct'}`));
  if(d.result)info.append(el('div','muted',d.result));
  row.append(info);$('decided').append(row);
 }
 for(const d of state.drafts.filter(d=>d.status==='pending'||d.status==='approving')){
  const card=el('article','card plan'+(d.status==='pending'?' pending':''));
  const top=el('div','top');top.append(el('h2','',d.title),el('span','badge'+(d.status==='approved'?' on':''),STATUS[d.status]||d.status));
  card.append(top,el('div','muted',`Draft ${d.id} · ${d.via==='paste'?'pasted by you':'sent by Instinct'} · received ${et(d.received_at)} ET`));
  if(d.note)card.append(el('p','',d.note));
  if(d.status!=='pending'){card.append(el('p','muted',d.result||''));$('drafts').append(card);continue;}
  const list=el('ol','plan-calls');
  for(const c of d.commands){
   const li=el('li');
   if(c.action==='create_series'||c.action==='replace_series'){
    const t=c.target,q=c.policy?.allow_quiet_hours;
    li.append(el('div','plan-when',c.action==='create_series'?'NEW STANDING CALL':'CHANGE STANDING CALL'),
     ...(c.action==='replace_series'?[el('div','muted',`Now: ${t?t.pattern:'unknown series'} · revision ${t?.revision??'?'} (expects ${c.expected_revision})`)]:[]),
     el('strong','',c.label),el('div','plan-when',c.pattern),el('div','muted','Next: '+c.next.join(' · ')),
     el('div','quote','“'+spokenText({...c,...c.policy})+'”'),el('div','muted',extras({...c.policy,message:c.message})+(c.pushover_alert?' · Pushover alert with each call':'')),
     el('div','muted',`Calls your phone ending 0221 · series ${c.series_id} · runs until turned off; CallMe asks you every 8 weeks whether to keep it`+(c.action==='replace_series'?' · days you edited by hand stay as you set them':'')));
    if(q)li.append(el('div','danger-text','Quiet hours: approving this allows calls between 10:30 PM and 5:00 AM.'));
   } else if(c.action==='end_series'){
    const t=c.target;
    li.append(el('div','plan-when danger-text','END STANDING CALL'),el('strong','',t?.label||c.series_id),el('div','muted',(t?`${t.pattern} · ${t.status} · revision ${t.revision} (expects ${c.expected_revision})`:'Unknown series')+(c.end_date?` · last day ${longDate(c.end_date)}`:'')));
   } else if(c.action==='cancel'){
    const t=c.target;
    li.append(el('div','plan-when danger-text','CANCEL'),el('strong','',t?.label||c.reminder_id),el('div','muted',t?`${et(t.call_at)} ET · currently ${t.status==='cancelled'?'already cancelled':t.enabled?'armed':'already ran or turned off'} · revision ${t.revision??'?'} (expects ${c.expected_revision})`:'Unknown reminder'),el('div','muted','Reminder '+c.reminder_id));
   } else if(c.action==='replace'){
    const t=c.target,q=quiet(c.local.at);
    const was=t?`${et(t.call_at)} ET · ${t.status==='replaced'?'already replaced':t.status==='cancelled'?'already cancelled':t.enabled?'armed':'already ran or turned off'} · revision ${t.revision??'?'} (expects ${c.expected_revision})`:'Unknown reminder';
    li.append(el('div','plan-when','CHANGE'),
     el('div','muted','Replaces: '+(t?.label||c.reminder_id)+' · '+was),
     ...(t?.message?[el('div','muted','Old message: “'+t.message+'”')]:[]),
     el('div','plan-when',`New: ${longDate(c.local.date)} · ${t12(c.local.at)} ${c.timezone} (UTC${c.local.offset}) · ${until(c.call_at)}`),el('strong','',c.label),
     el('div','quote','“'+spokenText({...c,...c.policy})+'”'),el('div','muted',extras({...c.policy,message:c.message})),
     el('div','muted',`Calls your phone ending 0221 · new reminder ${c.new_reminder_id}`+(c.planned_text_at?` · text planned ${et(c.planned_text_at)} ET`:'')),
     el('div','muted','If a call for the old reminder is ringing when you approve, nothing changes and Instinct is told.'));
    if(q)li.append(el('div','danger-text','Quiet hours: approving this allows a call between 10:30 PM and 5:00 AM.'));
   } else {
    const q=quiet(c.local.at);
    li.append(el('div','plan-when',`${longDate(c.local.date)} · ${t12(c.local.at)} ${c.timezone} (UTC${c.local.offset}) · ${until(c.call_at)}`),el('strong','',c.label),
     el('div','quote','“'+spokenText({...c,...c.policy})+'”'),el('div','muted',extras({...c.policy,message:c.message})),
     el('div','muted',`Calls your phone ending 0221 · reminder ${c.reminder_id}`+(c.planned_text_at?` · text planned ${et(c.planned_text_at)} ET`:'')));
    if(c.replaces_default)li.append(el('div','danger-text',`Replaces your default wake-up that morning (${c.replaces_default}). You get one call, not two.`));
    if(q)li.append(el('div','danger-text','Quiet hours: approving this allows a call between 10:30 PM and 5:00 AM.'));
   }
   list.append(li);
  }
  card.append(list,el('p','muted',readiness()+' Calls whose time has passed are not scheduled. You can still edit or delete each one afterwards.'));
  const actions=el('div','actions');
  const ok=el('button','','Approve');ok.onclick=async()=>{if(await confirmAction('Approve this draft exactly as shown?',`${d.commands.length} change${d.commands.length===1?'':'s'}. New calls are turned on; cancellations take effect now.`,'Approve'))await change('draft/approve',{id:d.id,hash:d.hash});};
  const no=el('button','danger','Reject');no.onclick=async()=>{if(await confirmAction('Reject this draft?','Nothing in it is scheduled or cancelled. Instinct can send a corrected proposal.','Reject draft'))await change('draft/reject',{id:d.id,hash:d.hash});};
  actions.append(ok,no);card.append(actions);$('drafts').append(card);
 }
}
function renderFollowups(){
 $('followups').replaceChildren();
 if(!state.followups.length)return;
 const card=el('div','card');card.append(el('h2','','Coming up: snoozes and repeat calls'));
 for(const f of state.followups){
  const row=el('div','activity top');row.append(el('span','',`${f.label} · ${f.kind==='snooze'?'snoozed call':'repeat call'} at ${et(f.due_at)} ET`));
  const b=el('button','secondary','Cancel');b.onclick=async()=>{if(await confirmAction('Cancel this call?','This '+(f.kind==='snooze'?'snoozed':'repeat')+' call for '+f.label+' will not be placed, and no further ones will follow from it.','Cancel call'))await change('followup/cancel',{id:f.id});};
  row.append(b);card.append(row);
 }
 $('followups').append(card);
}
function policyFields(){
 const m=$('if_unacknowledged').value;
 $('retry-row').hidden=m==='none';$('max-retries-box').hidden=m!=='retry';
 $('policy-note').textContent=($('snooze_minutes').value!=='0'?'The call ends with "Press 1 if you\'re up. Press 2 to snooze." After the snooze, it says "Press 1 when you\'re getting out of bed." ':'')+(m==='keep_calling'?'Hanging up, voicemail or any other key counts as not pressing 1. Repeat calls stop when you press 1, at 10:30 PM unless allowed, or after 2 hours as a safety limit.':'');
}
function reset() {$('editor').reset();$('id').value='';$('form-title').textContent='New schedule';$('cancel').hidden=true;dates();}
function dates() {policyFields();$('date-row').hidden=$('days').value!=='once';$('once').required=$('days').value==='once';}
function render() {
 renderDrafts();renderFollowups();
 $('email-check').hidden=!state.emailCheck;$('report').hidden=!state.emailCheck;$('report-note').hidden=!state.emailCheck;$('braindump').disabled=!state.callingConnected;$('email-check-note').hidden=!state.emailCheck;
 $('status').textContent=!state.callingConnected?'Calling is not connected. This interface saves schedules only. Owner setup is required before calls can work.':state.paused?'All calling is paused. Schedules can be saved, but none will call until you resume calling here.':'Calling is enabled. Only schedules marked On can place calls.';
 $('global-badge').textContent=state.paused?'Paused':'Enabled';
 $('pause-note').textContent=state.paused?'You control when calling resumes. No assistant action is needed.':'Pause every schedule at once without deleting it.';
 $('pause').textContent=state.paused?'Resume calling':'Pause all calls';$('pause').disabled=!state.callingConnected;
 if(!state.callingConnected){$('pause').textContent='Calling not connected';$('pause-note').textContent='No calling credentials or live trigger have been installed. You can save schedules, but this app cannot place calls.';}
 $('schedules').replaceChildren();$('past').replaceChildren();
 // Past one-time calls and replaced/cancelled reminders go in the collapsed drawer, not the main list.
 const nowLocal=new Date().toLocaleString('sv-SE',{timeZone:'America/New_York'}).slice(0,16).replace(' ','T');
 const isPast=s=>{const gone=s.reminder_status&&s.reminder_status!=='active';return gone||(s.days==='once'&&!s.enabled&&`${s.once_date}T${s.at}`<nowLocal);};
 const past=state.schedules.filter(s=>isPast(s)&&(!s.series_id||s.reminder_status==='replaced'||s.pinned));const current=state.schedules.filter(s=>!isPast(s)&&!s.series_id);renderStanding();
 $('past-drawer').hidden=!past.length;$('past-summary').textContent=`Past, replaced and cancelled (${past.length})`;
 for(const s of past.sort((a,b)=>(b.once_date+b.at).localeCompare(a.once_date+a.at))){
  const gone=s.reminder_status&&s.reminder_status!=='active';
  const row=el('div','past-row');
  const what=gone?(s.reminder_status==='replaced'?'Replaced':'Cancelled'):'Finished';
  row.append(el('div','',''));row.firstChild.append(el('strong','',s.label),el('div','muted',`${s.days==='once'?shortDate(s.once_date):dayNames[s.days]} · ${s.at} · ${what}`+(s.replaced_by?` by ${s.replaced_by}`:'')));
  const del=el('button','danger small','Delete');del.onclick=async()=>{if(await confirmAction('Delete this record?',s.label+' at '+s.at+' will be removed from this list. Past activity stays in your history.','Delete'))await change('delete',{id:s.id});};
  row.append(del);$('past').append(row);
 }
 if(!current.length){const empty=el('div','card empty');empty.append(el('div','icon','◷'),el('h3','','A quieter way to plan'),el('p','muted','Start with a time and a message. Your saved alarms will appear here.'));$('schedules').append(empty);}
 for(const s of current){
  const gone=s.reminder_status&&s.reminder_status!=='active';
  const card=el('article','card'+(gone?' retired':''));const top=el('div','top');
  top.append(el('h3','',s.label),el('span','badge'+(s.enabled&&!gone?' on':''),gone?(s.reminder_status==='replaced'?'Replaced':'Cancelled'):s.enabled?'On':'Off'));
  card.append(top);
  if(gone)card.append(el('p','danger-text',s.reminder_status==='replaced'?`Replaced by reminder ${s.replaced_by}. This one will not ring.`:'Cancelled by an approved proposal. This one will not ring.'));
  card.append(el('div','time',s.at),el('div','muted',(s.days==='once'?shortDate(s.once_date)+' · One time':dayNames[s.days])+' · Eastern Time'+(s.reminder_id?` · reminder ${s.reminder_id} rev ${s.revision}`:'')),el('div','quote',spokenText(s)),el('p','muted',extras(s)));
  const actions=el('div','actions');
  const edit=el('button','secondary','Edit');edit.onclick=()=>editSchedule(s);
  const toggle=el('button','secondary',s.enabled?'Turn off':'Turn on');toggle.onclick=async()=>{if(s.enabled||await confirmAction('Turn on this schedule?',state.paused?'Master pause is still on. This schedule can call after you resume calling.':'This schedule can place a call at its next selected time. Existing call-service charges apply.','Turn on'))await change('toggle',{id:s.id});};
  const del=el('button','danger','Delete');del.onclick=async()=>{if(await confirmAction('Delete this schedule?',s.label+' at '+s.at+' will be removed. Past activity stays in your history.','Delete schedule'))await change('delete',{id:s.id});};
  const test=el('button','secondary','Test call now');test.disabled=!state.callingConnected;test.onclick=async()=>{if(await confirmAction('Call your phone now?','Places one real call with this message right away, even while calling is paused. Existing call-service charges apply.','Call now'))await change('test',{id:s.id});};
  if(gone)actions.append(del);else actions.append(edit,toggle,test,del);card.append(actions);$('schedules').append(card);
 }
 $('activity').replaceChildren();
 if(!state.runs.length)$('activity').append(el('p','muted','No scheduled calls have run yet.'));
 for(const r of state.runs){const item=el('div','activity');item.append(el('strong','',r.label),el('br'),document.createTextNode(new Date(r.started_at).toLocaleString('en-US',{timeZone:'America/New_York'})+' ET · '+r.result));$('activity').append(item);}
}
function editSchedule(s){for(const key of ['id','label','at','days','message','repeats','snooze_minutes'])$(key).value=s[key];$('if_unacknowledged').value=mode(s);$('retry_minutes').value=s.retry_minutes||3;$('max_retries').value=s.max_retries||2;$('late_ok').checked=!!s.late_ok;$('once').value=s.once_date;$('enabled').checked=!!s.enabled;$('form-title').textContent='Edit schedule';$('cancel').hidden=false;dates();$('editor').scrollIntoView({behavior:'smooth',block:'start'});}
$('days').onchange=dates;
$('snooze_minutes').onchange=policyFields;$('if_unacknowledged').onchange=policyFields;
$('braindump').onclick=async()=>{if(busy)return;busy=true;error('');const b=$('braindump');b.disabled=true;
 try{await api('braindump',{});await refresh();$('status').textContent='Calling you now. Press 1 when it asks, then talk. Press # or hang up when you\'re done.';}
 catch(e){error(e.message);}finally{busy=false;b.disabled=false;}};
$('report').onclick=async()=>{if(busy)return;busy=true;error('');const b=$('report');b.disabled=true;b.textContent='Sending…';
 try{const r=await api('report',{});b.textContent='Sent ✓ '+new Date().toLocaleTimeString('en-US',{timeZone:'America/New_York',hour:'numeric',minute:'2-digit'});
  $('status').textContent=`Status report ${r.report_id} emailed to Instinct`+(r.exceptions?` (${r.exceptions} exception${r.exceptions>1?'s':''} flagged).`:'.');
  setTimeout(()=>{b.textContent='Send status report to Instinct';},8000);}
 catch(e){error(e.message);b.textContent='Send status report to Instinct';}finally{busy=false;b.disabled=false;}};
$('email-check').onclick=async()=>{if(busy)return;busy=true;error('');const b=$('email-check');b.disabled=true;b.textContent='Checking…';
 try{const r=await api('proposals/check',{});await refresh();
  const parts=[];if(r.staged)parts.push(`${r.staged} new proposal${r.staged>1?'s':''} staged as draft${r.staged>1?'s':''}; review at the top`);
  if(r.problems)parts.push(`${r.problems} had problems (Instinct was told what to fix)`);if(r.already)parts.push(`${r.already} already received`);
  if(r.rejected)parts.push(`${r.rejected} ignored: sender could not be verified`);
  $('status').textContent=r.busy?'A check was already running. Try again in a few seconds.':parts.length?parts.join('. ')+'.':'No new proposal emails.';}
 catch(e){error(e.message);}finally{busy=false;b.disabled=false;b.textContent='Check email now';}};
$('paste-go').onclick=async()=>{const text=$('paste').value.trim();if(!text)return;if(busy)return;busy=true;error('');
 try{const r=await api('draft/paste',{text});$('paste').value='';await refresh();$('status').textContent=r.draft_id?'Proposal staged as a draft. Review it at the top before approving.':'Already received earlier; nothing new was staged.';}catch(e){error(e.message);}finally{busy=false;}};
$('cancel').onclick=reset;
$('pause').onclick=async()=>{
 if(state.paused&&!await confirmAction('Resume calling?', 'Enabled schedules can place calls at the times you choose. Your existing call-service charges still apply. A call already being sent cannot be recalled.','Resume calling'))return;
 await change('pause',{paused:!state.paused});
};
$('editor').onsubmit=async event=>{
 event.preventDefault();if(busy)return;
 const s={};for(const key of FIELDS)s[key]=NUMS.includes(key)?Number($(key).value):$(key).value;
 s.once_date=$('once').value;s.enabled=$('enabled').checked;s.late_ok=$('late_ok').checked;
 if(s.enabled&&!state.paused&&!await confirmAction('Save an enabled schedule?', 'It can place a call at its next selected time. Existing call-service charges apply.','Save and enable'))return;
 busy=true;$('save').disabled=true;error('');
 try {await api('save',s);reset();await refresh();$('status').textContent='Schedule saved. '+(state.paused?'All calling remains paused.':'Only enabled schedules can call.');}catch(e){error(e.message);}finally{busy=false;$('save').disabled=false;}
};
refresh().catch(e=>{error(e.message);$('status').textContent='Could not load your schedules. No changes were made.';});
// Standing calls (series): one card each, with the next 7 days. Editing or skipping a day only changes that day.
function renderStanding(){
 const box=$('standing');box.replaceChildren();
 const list=(state.standing||[]).filter(x=>x.status==='active');
 box.hidden=!list.length;if(!list.length)return;
 box.append(el('div','top schedules-heading'),);box.firstChild.append(el('h2','','Standing calls'),el('span','badge','Repeat until turned off'));
 for(const x of list){
  const card=el('article','card'+(x.on?'':' retired'));const top=el('div','top');
  top.append(el('h3','',x.label),el('span','badge'+(x.on?' on':''),x.on?'On':'Off'));
  card.append(top,el('div','plan-when',x.pattern),el('div','quote','“'+x.message+'”'),
   el('p','muted',extras({...x.policy,message:x.message})+(x.pushover_alert?' · Pushover alert with each call':'')+` · series ${x.series_id} rev ${x.revision}.`));
  if(x.checkin_overdue)card.append(el('p','danger-text','8-week check-in: do you still want this call?'));
  const days=el('div');
  for(const s of state.schedules.filter(s=>s.series_id===x.series_id&&s.days==='once').sort((a,b)=>(a.once_date+a.at).localeCompare(b.once_date+b.at))){
   const gone=s.reminder_status&&s.reminder_status!=='active';
   const nowLocal=new Date().toLocaleString('sv-SE',{timeZone:'America/New_York'}).slice(0,16).replace(' ','T');
   if(`${s.once_date}T${s.at}`<nowLocal)continue;
   const row=el('div','past-row');const info=el('div');
   const what=gone?({replaced:'Replaced'+(s.replaced_by?' by '+s.replaced_by:''),skipped:'Skipped',ended:'Ended',removed:'Removed by a series change',dropped:'Not placed'}[s.reminder_status]||s.reminder_status):s.enabled?(s.pinned?'On · edited':'On'):'Off for this day';
   info.append(el('strong','',`${shortDate(s.once_date)} · ${t12(s.at)}`),el('div','muted',what));row.append(info);
   if(!gone){
    const acts=el('div','actions');
    const edit=el('button','secondary small','Edit day');edit.onclick=()=>editSchedule(s);
    const tog=el('button','secondary small',s.enabled?'Skip day':'Turn day on');tog.onclick=async()=>{if(!s.enabled||await confirmAction('Skip this day?',`No call on ${shortDate(s.once_date)}. The rest of "${x.label}" is unchanged.`,'Skip day'))await change('toggle',{id:s.id});};
    acts.append(edit,tog);row.append(acts);
   }
   days.append(row);
  }
  card.append(days);
  const actions=el('div','actions');
  const onoff=el('button','secondary',x.on?'Turn off':'Turn on');onoff.onclick=async()=>{if(x.on?await confirmAction('Turn off this standing call?','No call from it until you turn it back on. Missed days are not made up.','Turn off'):await confirmAction('Turn on this standing call?','Its upcoming days can call again. Existing call-service charges apply.','Turn on'))await change('series/toggle',{series_id:x.series_id,on:!x.on});};
  const end=el('button','danger','End');end.onclick=async()=>{if(await confirmAction('End this standing call?','All its upcoming days are removed. Instinct would need your approval to start it again.','End it'))await change('series/end',{series_id:x.series_id});};
  if(x.checkin_overdue){const keep=el('button','','Keep it');keep.onclick=()=>change('series/keep',{series_id:x.series_id});actions.append(keep);}
  actions.append(onoff,end);card.append(actions);box.append(card);
 }
}
