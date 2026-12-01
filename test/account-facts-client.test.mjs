import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFixtureStack } from './helpers/stack-fixture.mjs';
import { resolveStack } from '../lib/stacks.mjs';
import { HOME_ENV_NAME } from '../lib/brand.mjs';
import { budgetTokens, budgetView } from '../lib/budget-measure.mjs';
import { getNoteEntry } from '../lib/note-key.mjs';
import { baselineNoteHistory } from '../lib/note-history.mjs';

async function fixture(t, { scheme = 'bearer:ACCOUNT_FIXTURE_TOKEN', budget = 16000, off = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'account-facts-client-'));
  mkdirSync(join(root, 'home'));
  const previousMachine = process.env[HOME_ENV_NAME];
  process.env[HOME_ENV_NAME] = join(root, 'machine');
  t.after(() => { if (previousMachine === undefined) delete process.env[HOME_ENV_NAME]; else process.env[HOME_ENV_NAME] = previousMachine; });
  const server = spawn(process.execPath, ['--input-type=module', '-e', `
    import {createServer} from 'node:http';
    const server=createServer((req,res)=>{ const respond=()=>{res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify(req.url==='/token'?{access_token:'synthetic-oauth-access',token_type:'Bearer',expires_in:3600}:req.url.includes('/rpc')?{jsonrpc:'2.0',id:'probe',result:{ok:true}}:{ok:true})); }; if(req.url.includes('/slow')){process.send({delayed:true});setTimeout(respond,80);}else respond(); });
    server.listen(0,'127.0.0.1',()=>process.send({origin:'http://127.0.0.1:'+server.address().port}));
    process.on('SIGTERM',()=>{server.closeAllConnections();server.close(()=>process.exit());});
  `], {stdio:['ignore','ignore','pipe','ipc']});
  const children=[server];
  t.after(async()=>{for(const child of children)if(child.exitCode===null){const end=once(child,'exit');child.kill();await end;}rmSync(root,{recursive:true,force:true});});
  const [{origin}] = await once(server,'message');
  const aFile=join(root,'a.env'), bFile=join(root,'b.env');
  const writeCredential=(file,token)=>writeFileSync(file,`ACCOUNT_FIXTURE_TOKEN=${token}\nACCOUNT_FIXTURE_USER=synthetic-user\nACCOUNT_FIXTURE_PASS=${token}\nACCOUNT_FIXTURE_ID=synthetic-client\nACCOUNT_FIXTURE_SECRET=${token}\n`);
  writeCredential(aFile,'synthetic-account-a');writeCredential(bFile,'synthetic-account-b');
  const environmentConfig={auth:scheme,envFile:aFile,tokenUrl:origin+'/token'};
  createFixtureStack(root,{name:'one',environments:{local:{baseUrl:origin+'/a',...environmentConfig},
    staging:{baseUrl:origin+'/a',...environmentConfig,envFile:bFile}}});
  createFixtureStack(root,{name:'two',baseUrl:origin+'/a',environmentConfig:{...environmentConfig,envFile:bFile}});
  const library=await import('../lib/account-facts.mjs');
  function note(text,{stack='one',environment='local',shared=false}={}) {
    const scope=resolveStack(root,{stack,environment});
    return library.writeAccountFact(root,{scope,text,shared,relation:{alongside:true},stamp:{by:'agent',at:'2026-10-09T00:00:00.000Z'}});
  }
  const clientUrl=process.env.ACCOUNT_CLIENT_SOURCE ?? new URL('../lib/client.mjs',import.meta.url).href;
  const proc=spawn(process.execPath,['--input-type=module','-e',`import {apiRequest} from ${JSON.stringify(clientUrl)};
    process.on('message', async args => {try{process.send({result:await apiRequest(args)});}catch(error){process.send({error:error.stack});}});
    process.send({ready:true});`],{cwd:root,env:{PATH:process.env.PATH,HOME:join(root,'home'),[HOME_ENV_NAME]:join(root,'machine'),
      API_CONTEXT_DIR:root,API_FRICTION_OFF:'1',API_USAGE_LOG:join(root,'usage.jsonl'),API_BUDGET:String(budget),...(off?{API_CONTEXT_OFF:'1'}:{})},stdio:['ignore','ignore','pipe','ipc']});
  children.unshift(proc);
  let stderr='';proc.stderr.on('data',b=>stderr+=b);
  await once(proc,'message');
  const request=async args=>{const answer=once(proc,'message');proc.send({stack:'one',path:'/items',expect:[{status:200}],...args});
    const [{result,error}]=await answer;assert.equal(error,undefined,stderr);return result;};
  return {root,origin,note,request,waitDelayed:()=>once(server,'message'),rotate:(token='synthetic-account-next')=>writeCredential(aFile,token)};
}

const records = out => out.known?.account_facts?.records ?? [];

test('CONTEXT-2b account-only knowledge is labeled and isolated by stack, environment and primary target',async t=>{
  const f=await fixture(t);
  f.note('This credential belongs to a trial account.');
  f.note('The other stack has a separate account.',{stack:'two'});
  f.note('The staging credential has a separate limit.',{environment:'staging'});
  const one=await f.request({capture_context:false});
  assert.deepEqual(records(one).map(row=>row.text),['This credential belongs to a trial account.']);
  assert.equal(one.known.notes,undefined,'private account facts are not unlabeled universal notes');
  assert.equal(records(one)[0].at,'2026-10-09T00:00:00.000Z');
  assert.equal(records(one)[0].credential_state,'confirmed');
  assert.equal(records(one)[0].credential_reference,'bearer:ACCOUNT_FIXTURE_TOKEN');
  assert.deepEqual(records(await f.request({stack:'two'})).map(row=>row.text),['The other stack has a separate account.']);
  assert.deepEqual(records(await f.request({environment:'staging'})).map(row=>row.text),['The staging credential has a separate limit.']);
  assert.equal(records(await f.request({path:f.origin+'/sibling/items'})).length,0,'same origin and credential reference do not authorize sibling provider facts');
  assert.equal(records(await f.request({path:f.origin+'/a-unrelated/items'})).length,0,'base-path matching stays segment bounded');
});

test('CONTEXT-2b the same live client sees credential rotation without changing another environment and reconfirms only by a write',async t=>{
  const f=await fixture(t);
  f.note('The trial account cannot use organization endpoints.');
  f.note('Staging account fact.',{environment:'staging'});
  assert.equal(records(await f.request())[0]?.credential_state,'confirmed');
  f.rotate();
  assert.equal(records(await f.request())[0]?.credential_state,'changed');
  assert.equal(records(await f.request({environment:'staging'}))[0]?.credential_state,'confirmed');
  assert.equal(records(await f.request({capture_context:false}))[0]?.credential_state,'changed');
  f.note('The trial account cannot use organization endpoints.');
  assert.equal(records(await f.request())[0]?.credential_state,'confirmed');
});

test('CONTEXT-2b header, query, Basic and OAuth credential references deliver and detect drift without leaking values',async t=>{
  for(const scheme of ['header:X-Api-Key:ACCOUNT_FIXTURE_TOKEN','query:key:ACCOUNT_FIXTURE_TOKEN',
    'basic:ACCOUNT_FIXTURE_USER:ACCOUNT_FIXTURE_PASS','oauth:ACCOUNT_FIXTURE_ID:ACCOUNT_FIXTURE_SECRET'])await t.test(scheme,async t=>{
      const f=await fixture(t,{scheme});f.note('This credential belongs to a trial account.');
      const first=await f.request();assert.equal(first.status,200);assert.equal(records(first)[0]?.credential_state,'confirmed');
      assert.equal(records(first)[0]?.credential_reference,scheme.replace('X-Api-Key','x-api-key'));
      f.rotate();const second=await f.request();assert.equal(records(second)[0]?.credential_state,'changed');
      for(const value of ['synthetic-account-a','synthetic-account-next','synthetic-oauth-access'])assert.equal(JSON.stringify(second).includes(value),false);
    });
});

test('CONTEXT-2b a small request budget delivers every account fact with exact recovery and the changed-credential warning',async t=>{
  const f=await fixture(t,{budget:650});
  for(let n=0;n<8;n++)f.note(`Trial account restriction ${n}: ${'Read the account permission configuration. '.repeat(8)}`);
  f.rotate();const out=await f.request({capture_context:false});
  const receipt=out.known?.account_facts;assert.ok(receipt,'fact-only context survives compaction');
  assert.equal(receipt.total,8);assert.equal(receipt.shown,receipt.records?.length??0);
  // No count limit on a request: every fact is shown and none is omitted.
  assert.equal(receipt.shown,8);assert.equal(receipt.omitted,0);
  assert.match(receipt.show_command,/show --stack one --env local --scope account/);
  assert.ok(records(out).some(row=>row.credential_state==='changed')||receipt.credential_changed>0,'omissions must not erase credential drift');
  assert.ok(budgetTokens(out)<=650 || out.budget_min,'budget is bounded or names mandatory minimum');
});

test('CONTEXT-2b API_CONTEXT_OFF suppresses private and shared account delivery',async t=>{
  const f=await fixture(t,{off:true});f.note('Private account guidance.');f.note('Shared account guidance.',{shared:true});
  assert.equal((await f.request()).known,null);
});


test('CONTEXT-2b protocol requests receive labeled account facts and preserve their recovery receipt under budget',async t=>{
  const f=await fixture(t,{budget:800});
  f.note('RPC access is restricted to the trial account.');
  const args={protocol:'jsonrpc',path:'/rpc',rpc:{method:'account.read',id:'probe'},capture_context:false};
  const out=await f.request(args);assert.equal(out.status,200);assert.equal(out.ok,true);
  assert.equal(records(out)[0]?.text,'RPC access is restricted to the trial account.');
  assert.equal(records(await f.request({...args,path:f.origin+'/sibling/rpc'})).length,0);
  for(let n=0;n<8;n++)f.note(`RPC account limit ${n}: ${'Use the trial project. '.repeat(15)}`);
  f.rotate();const small=await f.request(args);const receipt=small.known?.account_facts;
  assert.equal(receipt.total,9);assert.equal(receipt.shown,9);assert.equal(receipt.omitted,0);
  assert.match(receipt.show_command,/show --stack one --env local --scope account/);
  assert.ok(receipt.credential_changed>0);assert.ok(budgetTokens(small)<=800||small.budget_min);
});


test('CONTEXT-2b a protocol call at API_BUDGET=100 keeps its account facts whole (decision 0037)',async t=>{
  const f=await fixture(t,{budget:100});
  const texts=['RPC access is restricted to the trial account.',`RPC account limit: ${'Use the trial project only. '.repeat(12)}`];
  for(const text of texts)f.note(text);
  const out=await f.request({protocol:'jsonrpc',path:'/rpc',rpc:{method:'account.read',id:'probe'},capture_context:false});
  assert.equal(out.status,200);
  assert.deepEqual(records(out).map(row=>row.text).sort(),[...texts].sort());
  assert.equal(out.known.account_facts.shown,2);
  assert.ok(Buffer.byteLength(JSON.stringify(budgetView(out)))<=400||out.budget_min);
});


// A11: an account fact stored over the write limit (edited by hand or saved
// by an older version) is delivered cut to at most 8,192 characters; one over
// 16,384 characters is withheld whole at reading and named, as before.
test('CONTEXT-2b stored account facts over the limit: cut up to 16,384 characters, withheld whole beyond it',async t=>{
  const f=await fixture(t);
  const edit=(saved,text)=>{const file=join(f.root,saved.file),store=JSON.parse(readFileSync(file,'utf8'));
    const entry=getNoteEntry(store,saved.key);entry.notes[entry.notes.length-1]=text;delete entry.note_integrity;baselineNoteHistory(entry);
    writeFileSync(file,JSON.stringify(store));};
  edit(f.note('Placeholder fact one.'),`Long account fact. ${'a'.repeat(12000)} marker-account-end`);
  const out=await f.request();
  assert.equal(out.status,200);
  const [cut]=records(out);
  assert.ok(cut.text.startsWith('Long account fact.')&&cut.text.length<=8192&&cut.text.includes('\n[NOTE_CUT:')&&!cut.text.includes('marker-account-end'),`${cut.text.length}`);
  assert.match(cut.text,/Read all of it with .*show --stack one --env local --scope account\.\]$/u);
  edit({...f.note('Placeholder fact two.'),},`Very long account fact. ${'b'.repeat(17000)}`);
  const withheld=await f.request();
  assert.ok(!records(withheld).some(row=>row.text.startsWith('Very long account fact.')),'the fact over 16,384 characters is not delivered');
  assert.ok(withheld.known.account_facts.issues?.includes('ACCOUNT_NOTE_WITHHELD'),JSON.stringify(withheld.known.account_facts));
  t.diagnostic(JSON.stringify({ records: records(withheld).map(row=>row.text.length), total: withheld.known.account_facts.total, shown: withheld.known.account_facts.shown, issues: withheld.known.account_facts.issues }));
});


test('CONTEXT-2b an in-flight credential rotation is compared with the credential actually dispatched',async t=>{
  const f=await fixture(t);f.note('This credential belongs to a trial account.');
  const waiting=f.waitDelayed();const pending=f.request({path:'/slow',capture_context:false});
  await waiting;f.rotate();
  assert.equal(records(await pending)[0]?.credential_state,'confirmed','response belongs to the original credential');
  assert.equal(records(await f.request())[0]?.credential_state,'changed','next dispatch sees rotated file');
});

test('CONTEXT-2b a refused request keeps every account fact, with its recovery command, inside the budget measure',async t=>{
  const f=await fixture(t,{budget:500});
  for(let n=0;n<8;n++)f.note(`Account limit ${n}: ${'Read account permission settings. '.repeat(20)}`);
  f.rotate();const out=await f.request({headers:{authorization:'Bearer literal-synthetic-value'}});
  assert.equal(out.mode,'refused');assert.equal(out.known.account_facts.total,8);
  // No count limit on a request (brief of November 30, 2026, L1 and L3).
  assert.equal(out.known.account_facts.shown,8);assert.equal(out.known.account_facts.omitted,0);assert.equal(records(out).length,8);
  assert.ok(out.known.account_facts.credential_changed>0);
  assert.match(out.known.account_facts.show_command,/show --stack one --env local --scope account/);
  assert.ok(budgetTokens(out)<=500||out.budget_min);
});


test('CONTEXT-2b a missing configured credential leaves its saved limitation visible on HTTP and protocol refusals',async t=>{
  const f=await fixture(t);f.note('This credential is limited to the trial account.');f.rotate('');
  const http=await f.request();assert.equal(records(http)[0]?.credential_state,'missing');
  const rpc=await f.request({protocol:'jsonrpc',path:'/rpc',rpc:{method:'account.read',id:'probe'}});
  assert.equal(rpc.error?.code,'AUTH_ENV_MISSING');assert.equal(records(rpc)[0]?.credential_state,'missing');
});

test('CONTEXT-2b an unreadable account store is named without changing the request outcome or exposing its contents',async t=>{
  const f=await fixture(t);const note=f.note('This account has a trial restriction.');
  writeFileSync(join(f.root,note.file),'{not valid private data');
  for(const args of [{},{protocol:'jsonrpc',path:'/rpc',rpc:{method:'account.read',id:'probe'}}]){
    const out=await f.request(args);assert.equal(out.status,200);assert.equal(out.ok,true);
    assert.deepEqual(out.known.account_facts.issues,[{code:'ACCOUNT_FACTS_UNAVAILABLE'}]);
    assert.match(out.known.account_facts.show_command,/show --stack one --env local --scope account/);
    assert.equal(JSON.stringify(out).includes('not valid private data'),false);
  }
});

test('LT3: more than five account facts are all delivered on HTTP, on a refusal before sending and on JSON-RPC',async t=>{
  const f=await fixture(t,{budget:100});
  const texts=Array.from({length:12},(_,n)=>`Account fact ${n}: this credential reaches the trial tier only. marker-account-${n}`);
  for(const text of texts)f.note(text);
  const check=(out,label)=>{
    assert.deepEqual(records(out).map(row=>row.text).sort(),[...texts].sort(),`${label}: ${JSON.stringify(out.known?.account_facts)}`);
    assert.equal(out.known.account_facts.total,12,label);assert.equal(out.known.account_facts.shown,12,label);
    assert.equal(out.known.account_facts.omitted,0,label);
    assert.match(out.known.account_facts.show_command,/show --stack one --env local --scope account/,label);
  };
  check(await f.request({capture_context:false}),'HTTP read');
  const refused=await f.request({headers:{authorization:'Bearer literal-synthetic-value'}});
  assert.equal(refused.mode,'refused');check(refused,'refused before sending');
  const rpc=await f.request({protocol:'jsonrpc',path:'/rpc',rpc:{method:'account.read',id:'probe'}});
  check(rpc,'JSON-RPC');
});

test('L14: show --scope account prints every one of 105 account facts, with and without --history, as a request delivers them',async t=>{
  const f=await fixture(t,{budget:100});
  const texts=Array.from({length:105},(_,n)=>`Account fact ${n}: this credential reaches the trial tier only. marker-show-${n}`);
  for(const text of texts)f.note(text);
  const delivered=await f.request({capture_context:false});
  assert.equal(records(delivered).length,105);
  const cli=new URL('../bin/cli.mjs',import.meta.url).pathname;
  const env={PATH:process.env.PATH,HOME:join(f.root,'home'),[HOME_ENV_NAME]:join(f.root,'machine'),API_CONTEXT_DIR:f.root,API_FRICTION_OFF:'1',NO_COLOR:'1',SANNR_TELEMETRY:'0',DO_NOT_TRACK:'1'};
  for(const extra of [[],['--history']]){
    const run=spawn(process.execPath,[cli,'show','--stack','one','--env','local','--scope','account','--json',...extra],{cwd:f.root,env,stdio:['ignore','pipe','pipe']});
    let stdout='';run.stdout.on('data',b=>stdout+=b);await once(run,'close');
    const shown=JSON.parse(stdout);
    assert.deepEqual(shown.records.map(row=>row.text).sort(),[...texts].sort(),extra.join(' '));
    assert.equal(shown.omitted,0);
    const human=spawn(process.execPath,[cli,'show','--stack','one','--env','local','--scope','account','--human',...extra],{cwd:f.root,env,stdio:['ignore','pipe','pipe']});
    let text='';human.stdout.on('data',b=>text+=b);await once(human,'close');
    for(const fact of texts)assert.ok(text.includes(fact),`${extra.join(' ')}: ${fact}`);
    assert.doesNotMatch(text,/Omitted/u);
  }
});
