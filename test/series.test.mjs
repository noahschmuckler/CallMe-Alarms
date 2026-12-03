// Recurring calls ("standing calls"): brief section 9. Simulated dispatch only; no real call is placed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {makeDB} from './d1.mjs';
import {tick,followUp} from '../src/worker.js';
import {submit,decideDraft,receipt} from '../src/intake.js';
import {buildReport} from '../src/report.js';
import {checkDraft} from '../src/approvelink.js';
import {localToMs,localParts} from '../src/policy.js';
import {nextDates,patternText,normalizeSeriesCommand,materialize,sweepDropped,dueAlerts,setSeriesOn,endSeriesByOwner,keepSeries,WINDOW_DAYS} from '../src/series.js';

const MIN=60000;
const NOW=Date.parse('2026-12-05T15:00:00Z');            // Sat Dec 5 2026, 10:00 AM New York
const at=(date,hm)=>localToMs(date,hm);
function setup(){const DB=makeDB('schema.sql');DB.raw.exec('UPDATE settings SET paused=0');return {DB,CALLME_SECRET:'x',PLAN_TOKEN:'p',APPROVE_LINK_KEY:'k'};}
const all=(env,sql,...a)=>env.DB.raw.prepare(sql).all(...a);
const one=(env,sql,...a)=>env.DB.raw.prepare(sql).get(...a);
const post=(env,body,now=NOW)=>submit(env,JSON.stringify(body),'transport',now);
async function approveLatest(env,now=NOW){const d=all(env,"SELECT * FROM drafts WHERE status='pending'").pop();return decideDraft(env,d.id,d.hash,true,now);}
function backend(){const calls=[];const dispatch=async s=>{const id='c'+calls.length;calls.push({id,sid:s.id,label:s.label,date:s.once_date});return id;};
  return {calls,dispatch,fetcher:async()=>({ok:true,json:async()=>({status:'completed',digits:'1',acknowledged:true})})};}
async function run(env,b,from,to,step=MIN){for(let t=from;t<=to;t+=step){await tick(env,t,b.dispatch);await followUp(env,t,b.fetcher);await sweepDropped(env,t);}}

const wake=(o={})=>({version:1,action:'create_series',command_id:'ser-wake-1',series_id:'wake-default',label:'Default wake-up',kind:'wake',
  days:'weekdays',at:'07:00',timezone:'America/New_York',start_date:'2026-12-07',message:'Good morning Noah. Time to get up.',
  policy:{snooze_minutes:30,max_snoozes:1,if_unacknowledged:'keep_calling',retry_every_minutes:3},...o});
const weekly=(o={})=>({version:1,action:'create_series',command_id:'ser-wed-1',series_id:'wed-update',label:'Weekly update call',kind:'meeting_join',
  days:['wed'],at:'08:00',timezone:'America/New_York',start_date:'2026-12-09',message:"It's 8 o'clock. Join the weekly update call now.",
  policy:{},pushover_alert:true,...o});
async function approvedWake(env,o={}){assert.equal((await post(env,wake(o))).status,202);await approveLatest(env);}
const occ=(env,sid='wake-default')=>all(env,`SELECT o.occurrence_date d,o.state,r.status,sc.at,sc.enabled,sc.pinned FROM occurrences o LEFT JOIN reminders r ON r.reminder_id=o.reminder_id LEFT JOIN schedules sc ON sc.id=o.schedule_id WHERE o.series_id=? ORDER BY o.occurrence_date`,sid);

test('dates: daily, weekdays and set weekdays; per-day times; New York time across DST',()=>{
  const n=c=>normalizeSeriesCommand({...wake(),...c},NOW);
  assert.deepEqual(nextDates(n({days:'daily'}),'2026-12-05',3).map(d=>d.date),['2026-12-07','2026-12-08','2026-12-09']);   // starts Dec 7
  assert.deepEqual(nextDates(n({}),'2026-12-10',3).map(d=>d.date),['2026-12-10','2026-12-11','2026-12-14']);              // skips the weekend
  const tt=n({days:['tue','thu'],at_by_day:{thu:'07:30'}});
  assert.deepEqual(nextDates(tt,'2026-12-07',3),[{date:'2026-12-08',at:'07:00'},{date:'2026-12-10',at:'07:30'},{date:'2026-12-15',at:'07:00'}]);
  assert.equal(patternText(tt),'Every Tuesday and Thursday at 7:00 AM (Thu 7:30 AM), starting Mon, Dec 7');
  assert.equal(patternText(n({})),'Every weekday at 7:00 AM, starting Mon, Dec 7');
  // 7:00 AM local is 12:00Z in winter and 11:00Z after the March 14, 2027 change; the 2:30 AM gap does not exist.
  assert.equal(new Date(at('2027-03-12','07:00')).toISOString(),'2027-03-12T12:00:00.000Z');
  assert.equal(new Date(at('2027-03-15','07:00')).toISOString(),'2027-03-15T11:00:00.000Z');
  assert.equal(at('2027-03-14','02:30'),null);
});

test('DST: a series keeps its wall-clock time across the change; a nonexistent time is recorded, never rung',async()=>{
  const env=setup();const now=Date.parse('2027-03-11T15:00:00Z');
  await post(env,wake({days:'daily',start_date:'2027-03-12'}),now);await approveLatest(env,now);
  await post(env,wake({command_id:'late-1',series_id:'night',label:'Night',kind:'check_in',days:'daily',at:'02:30',start_date:'2027-03-12',policy:{allow_quiet_hours:true}}),now);await approveLatest(env,now);
  const r=all(env,"SELECT once_date,call_at FROM schedules sc JOIN reminders r ON r.reminder_id=sc.reminder_id WHERE sc.series_id='wake-default' ORDER BY once_date");
  assert.equal(r.find(x=>x.once_date==='2027-03-13').call_at,'2027-03-13T12:00:00.000Z');
  assert.equal(r.find(x=>x.once_date==='2027-03-15').call_at,'2027-03-15T11:00:00.000Z');
  assert.equal(occ(env,'night').find(o=>o.d==='2027-03-14').state,'dst_gap');
  const {report}=await buildReport(env,now);
  assert.ok(report.exceptions.some(e=>/no call on 2027-03-14/.test(e)));
});

test('proposals are inert; forged approval fields and quiet hours rejected; duplicates are idempotent',async()=>{
  const env=setup();
  for(const bad of [wake({approved:true}),wake({approved_by:'noah'}),wake({at:'04:30'}),wake({days:['funday']}),wake({kind:'party'}),wake({start_date:'2026-12-01'})])
    await assert.rejects(post(env,bad),e=>e.status===400);
  assert.equal((await post(env,wake({at:'04:30',policy:{allow_quiet_hours:true}}))).status,202);   // only with explicit permission
  const env2=setup();
  const a=await post(env2,wake());assert.equal(a.status,202);
  assert.equal(one(env2,'SELECT count(*) n FROM series').n,0);assert.equal(one(env2,'SELECT count(*) n FROM schedules').n,0);   // nothing armed
  const b=await post(env2,wake());assert.equal(b.body.receipts[0].duplicate,true);                       // same command again
  await assert.rejects(post(env2,wake({command_id:'other'})),e=>e.status===409&&/already proposed/.test(e.problems.join(' ')));
  assert.equal(one(env2,'SELECT count(*) n FROM drafts').n,1);
});

test('approval: series armed with revision 1; the next 7 days materialized as one call per date',async()=>{
  const env=setup();await approvedWake(env);
  const s=one(env,"SELECT * FROM series");assert.equal(s.revision,1);assert.equal(s.checkin_due,'2027-01-30');
  assert.deepEqual(occ(env).map(o=>o.d),['2026-12-07','2026-12-08','2026-12-09','2026-12-10','2026-12-11']);   // Sat Dec 5 + 7 days: weekdays only
  assert.ok(occ(env).every(o=>o.status==='active'&&o.at==='07:00'&&o.enabled===1));
  await materialize(env,NOW+20*MIN);assert.equal(occ(env).length,5);                      // idempotent
  await materialize(env,NOW+4*86400000);assert.equal(occ(env).length,7);                  // window rolls forward (Wed Dec 9): Dec 14, 15
  const rc=await receipt(env,'ser-wake-1');
  assert.equal(rc.state,'armed');assert.equal(rc.series_id,'wake-default');assert.equal(rc.series_revision,1);
  assert.deepEqual(rc.next_dates,['2026-12-07 07:00','2026-12-08 07:00','2026-12-09 07:00']);
  assert.equal(rc.pattern,'Every weekday at 7:00 AM, starting Mon, Dec 7');
});

test('dispatch: one call per date at 7:00 AM, none on the weekend; events carry series_id and date',async()=>{
  const env=setup();await approvedWake(env);const b=backend();
  await run(env,b,at('2026-12-07','06:58'),at('2026-12-07','07:05'));
  assert.equal(b.calls.length,1);assert.equal(b.calls[0].date,'2026-12-07');
  const rc=await receipt(env,'ser-wake-1');   // occurrence events reach Instinct through the series receipt
  assert.ok(rc.events.length&&rc.events.every(e=>e.series_id==='wake-default'&&e.occurrence_date==='2026-12-07'));
  assert.equal(rc.events.at(-1).outcome,'acknowledged');
});

test('skip a day (cancel the occurrence): only that day; "skipped" never escalates; works beyond the 7-day window',async()=>{
  const env=setup();await approvedWake(env);
  await post(env,{version:1,action:'cancel',command_id:'skip-1',reminder_id:'wake-default-2026-12-08',expected_revision:1});await approveLatest(env);
  const rc=await receipt(env,'skip-1');assert.equal(rc.state,'skipped');assert.match(rc.detail,/series continues/);
  assert.equal(occ(env).find(o=>o.d==='2026-12-08').status,'skipped');
  assert.deepEqual(occ(env).filter(o=>o.status==='active').map(o=>o.d),['2026-12-07','2026-12-09','2026-12-10','2026-12-11']);
  assert.equal(one(env,"SELECT outcome FROM events WHERE reminder_id='wake-default-2026-12-08'").outcome,'skipped');
  // Dec 23 is outside the window: it is materialized on demand, then skipped, and never re-created later.
  await post(env,{version:1,action:'cancel',command_id:'skip-2',reminder_id:'wake-default-2026-12-23',expected_revision:1});await approveLatest(env);
  assert.equal((await receipt(env,'skip-2')).state,'skipped');
  await materialize(env,at('2026-12-20','12:00'));
  assert.equal(occ(env).find(o=>o.d==='2026-12-23').status,'skipped');
  const b=backend();await run(env,b,at('2026-12-08','06:55'),at('2026-12-08','08:00'));assert.equal(b.calls.length,0);   // no call, no retries
});

test('move a day (replace the occurrence), then change the pattern: edited and skipped days are left alone',async()=>{
  const env=setup();await approvedWake(env);
  await post(env,{version:1,action:'replace',command_id:'mv-1',reminder_id:'wake-default-2026-12-09',expected_revision:1,new_reminder_id:'wake-1209-early',
    label:'Early wake',call_at:'2026-12-09T06:15:00-05:00',timezone:'America/New_York',message:'Early start today.',policy:{}});await approveLatest(env);
  await post(env,{version:1,action:'cancel',command_id:'skip-1',reminder_id:'wake-default-2026-12-10',expected_revision:1});await approveLatest(env);
  // Noah edits Friday by hand in the app (pinned).
  env.DB.raw.exec("UPDATE schedules SET at='06:40',pinned=1,revision=revision+1 WHERE reminder_id='wake-default-2026-12-11'");
  await post(env,{...wake({at:'06:45'}),action:'replace_series',command_id:'ser-wake-2',expected_revision:1});await approveLatest(env);
  const o=Object.fromEntries(occ(env).map(x=>[x.d,x]));
  assert.equal(o['2026-12-07'].at,'06:45');assert.equal(o['2026-12-08'].at,'06:45');
  assert.equal(o['2026-12-09'].status,'replaced');assert.equal(o['2026-12-10'].status,'skipped');assert.equal(o['2026-12-11'].at,'06:40');
  assert.equal(one(env,"SELECT call_at FROM reminders WHERE reminder_id='wake-default-2026-12-07'").call_at,'2026-12-07T11:45:00.000Z');
  assert.equal(one(env,"SELECT revision FROM series").revision,2);
  const old=await receipt(env,'ser-wake-1');assert.equal(old.state,'replaced');
  const nw=await receipt(env,'ser-wake-2');assert.equal(nw.state,'armed');assert.equal(nw.series_revision,2);
  assert.deepEqual(nw.changed_days.map(d=>d.date+':'+d.status),['2026-12-09:replaced','2026-12-10:skipped','2026-12-11:edited']);
  // A stale revision is refused at intake; nothing changes.
  await assert.rejects(post(env,{...wake({at:'06:30'}),action:'replace_series',command_id:'ser-wake-3',expected_revision:1}),e=>e.status===409&&/revision 2/.test(e.problems.join(' ')));
  // Dropping Friday from the pattern removes only unedited Fridays.
  await post(env,{...wake({days:['mon','tue','wed','thu'],at:'06:45'}),action:'replace_series',command_id:'ser-wake-4',expected_revision:2});await approveLatest(env);
  assert.equal(Object.fromEntries(occ(env).map(x=>[x.d,x]))['2026-12-11'].status,'active');   // pinned Friday stays
  const b=backend();await run(env,b,at('2026-12-09','06:00'),at('2026-12-09','07:30'));
  assert.deepEqual(b.calls.map(c=>c.label),['Early wake']);                                     // one call that morning
});

test('a one-off wake call on a default morning replaces that day, never stacks',async()=>{
  const env=setup();await approvedWake(env);
  const r=await post(env,{version:1,action:'create',command_id:'one-1',reminder_id:'wake-1208-flight',kind:'wake',label:'Flight wake-up',
    call_at:'2026-12-08T05:30:00-05:00',timezone:'America/New_York',message:'Flight day. Get up.',policy:{}});
  assert.equal(r.status,202);
  const d=all(env,"SELECT * FROM drafts WHERE status='pending'")[0];
  const chk=await checkDraft(env,d,NOW);assert.ok(chk.lines.some(l=>/Replaces the default wake-up that day \(wake-default-2026-12-08\)/.test(l)));
  await approveLatest(env);
  assert.equal(occ(env).find(o=>o.d==='2026-12-08').status,'replaced');
  assert.equal(one(env,"SELECT replaced_by FROM reminders WHERE reminder_id='wake-default-2026-12-08'").replaced_by,'wake-1208-flight');
  const b=backend();await run(env,b,at('2026-12-08','05:00'),at('2026-12-08','07:30'));
  assert.deepEqual(b.calls.map(c=>c.label),['Flight wake-up']);
  // A non-wake one-off is not treated as a replacement.
  await post(env,{version:1,action:'create',command_id:'one-2',reminder_id:'meds-1209',label:'Meds',call_at:'2026-12-09T06:00:00-05:00',timezone:'America/New_York',message:'Meds.',policy:{}});
  assert.equal(JSON.parse(all(env,"SELECT commands FROM drafts WHERE status='pending'")[0].commands)[0].replaces_default,undefined);
});

test('master pause: no call, no catch-up after resume, no backfill; the missed day is reported as dropped',async()=>{
  const env=setup();await approvedWake(env);const b=backend();
  env.DB.raw.exec('UPDATE settings SET paused=1');
  await run(env,b,at('2026-12-07','06:58'),at('2026-12-07','07:10'));
  env.DB.raw.exec('UPDATE settings SET paused=0');
  await run(env,b,at('2026-12-07','07:11'),at('2026-12-07','08:00'));
  assert.equal(b.calls.length,0);
  assert.equal(occ(env).find(o=>o.d==='2026-12-07').status,'dropped');
  assert.equal(one(env,"SELECT outcome FROM events WHERE reminder_id='wake-default-2026-12-07'").outcome,'dropped');
  const rc=await receipt(env,'ser-wake-1');assert.deepEqual(rc.events.map(e=>[e.occurrence_date,e.outcome]),[['2026-12-07','dropped']]);
  await run(env,b,at('2026-12-08','06:59'),at('2026-12-08','07:01'));assert.equal(b.calls.length,1);   // next day rings normally
});

test('owner turns a series off and on: no backfill; skipped and edited days stay as they are; end and keep',async()=>{
  const env=setup();await approvedWake(env);
  env.DB.raw.exec("UPDATE schedules SET enabled=0,pinned=1 WHERE reminder_id='wake-default-2026-12-09'");     // skipped in the app
  await setSeriesOn(env,'wake-default',false,NOW);
  assert.ok(occ(env).every(o=>o.enabled===0));
  const b=backend();await run(env,b,at('2026-12-07','06:59'),at('2026-12-07','07:01'));assert.equal(b.calls.length,0);
  await setSeriesOn(env,'wake-default',true,at('2026-12-07','12:00'));
  const o=Object.fromEntries(occ(env).map(x=>[x.d,x]));
  assert.equal(o['2026-12-07'].enabled,0);assert.equal(o['2026-12-08'].enabled,1);assert.equal(o['2026-12-09'].enabled,0);
  assert.ok(await keepSeries(env,'wake-default',Date.parse('2027-01-31T15:00:00Z')));
  assert.equal(one(env,'SELECT checkin_due FROM series').checkin_due,'2027-03-28');
  assert.ok(await endSeriesByOwner(env,'wake-default',NOW+3*86400000));
  assert.ok(occ(env).filter(x=>x.d>='2026-12-09').every(x=>x.status==='ended'||x.enabled===0));
  await materialize(env,NOW+4*86400000);assert.equal(all(env,"SELECT count(*) n FROM occurrences WHERE occurrence_date>'2026-12-12'")[0].n,0);
});

test('end_series by proposal: future days ended, receipt says ended; stale revision is a conflict',async()=>{
  const env=setup();await approvedWake(env);
  await post(env,{version:1,action:'end_series',command_id:'end-1',series_id:'wake-default',expected_revision:1,end_date:'2026-12-08'});
  const d=all(env,"SELECT * FROM drafts WHERE status='pending'")[0];
  assert.ok((await checkDraft(env,d,NOW)).lines.some(l=>/END SERIES wake-default after Tue, Dec 8/.test(l)));
  await approveLatest(env);
  const o=Object.fromEntries(occ(env).map(x=>[x.d,x.status]));
  assert.equal(o['2026-12-08'],'active');assert.equal(o['2026-12-09'],'ended');
  assert.equal((await receipt(env,'end-1')).state,'ended');
  await assert.rejects(post(env,{version:1,action:'end_series',command_id:'end-2',series_id:'wake-default',expected_revision:1}),e=>e.status===409);
});

test('occurrences do not count against the 30-command or 10-draft limits',async()=>{
  const env=setup();await approvedWake(env);await post(env,weekly());await approveLatest(env);
  await materialize(env,NOW+30*86400000);
  assert.ok(one(env,'SELECT count(*) n FROM occurrences').n>5);
  assert.equal(one(env,'SELECT count(*) n FROM commands').n,2);
  for(let i=0;i<9;i++)assert.equal((await post(env,{version:1,action:'create',command_id:'c'+i,reminder_id:'r'+i,label:'x',call_at:'2026-12-20T12:0'+i+':00-05:00',timezone:'America/New_York',message:'x',policy:{}})).status,202);
});

test('approval page and status report: pattern in words, next 3 dates, standing calls block; Pushover alert once per call',async()=>{
  const env=setup();await approvedWake(env);
  await post(env,weekly());
  const d=all(env,"SELECT * FROM drafts WHERE status='pending'")[0];
  const chk=await checkDraft(env,d,NOW);assert.ok(chk.ok,chk.problems.join(';'));
  assert.ok(chk.lines.some(l=>/NEW SERIES: "Weekly update call", Every Wednesday at 8:00 AM, starting Wed, Dec 9 .*Pushover alert/.test(l)));
  assert.ok(chk.lines.includes('Next: Wed, Dec 9 8:00 AM; Wed, Dec 16 8:00 AM; Wed, Dec 23 8:00 AM'));
  await approveLatest(env);
  env.DB.raw.exec("UPDATE schedules SET enabled=0,pinned=1 WHERE reminder_id='wake-default-2026-12-10'");
  const {report,text}=await buildReport(env,NOW);
  const w=report.standing_calls.find(s=>s.series_id==='wed-update');
  assert.deepEqual(w.next_dates,['2026-12-09 08:00','2026-12-16 08:00','2026-12-23 08:00']);
  assert.equal(w.pattern,'Every Wednesday at 8:00 AM, starting Wed, Dec 9');assert.equal(w.kind,'meeting_join');assert.equal(w.pushover_alert,true);
  assert.match(text,/Standing calls \(2\):/);
  assert.match(text,/"Default wake-up" wake-default rev 1 \[on\] wake: Every weekday at 7:00 AM/);
  assert.match(text,/2026-12-10: edited/);
  assert.ok(report.schedules.filter(s=>s.series_id==='wed-update').every(s=>s.occurrence_date==='2026-12-09'&&s.call_kind==='meeting_join'));
  // Pushover alert: due once the call is dispatched, handed out exactly once; no snooze offered on the meeting call.
  const b=backend();await run(env,b,at('2026-12-09','07:59'),at('2026-12-09','08:00'));
  const wedCall=b.calls.find(c=>c.label==='Weekly update call');assert.ok(wedCall);
  assert.equal(one(env,"SELECT snooze_minutes FROM schedules WHERE reminder_id='wed-update-2026-12-09'").snooze_minutes,0);
  const al=await dueAlerts(env,at('2026-12-09','08:01'));
  assert.deepEqual(al.map(a=>[a.series_id,a.occurrence_date]),[['wed-update','2026-12-09']]);
  assert.match(al[0].title,/8:00 AM: Weekly update call/);
  assert.deepEqual(await dueAlerts(env,at('2026-12-09','08:02')),[]);
  // An unknown outcome is reported as unknown, never as a miss.
  const {report:r2}=await buildReport(env,at('2026-12-09','08:05'));
  const rc=r2.recent_calls.find(c=>c.label==='Weekly update call');assert.ok(rc);assert.doesNotMatch(JSON.stringify(rc),/missed/i);
});

test('check-in: after 8 weeks the report asks whether to keep the series',async()=>{
  const env=setup();await approvedWake(env);
  const {report}=await buildReport(env,Date.parse('2027-01-30T15:00:00Z'));
  assert.ok(report.exceptions.some(e=>/8-week check-in/.test(e)));
});
