import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {heartbeatStatus,runMonitorOnce} from '../../../app/scripts/float-mainnet-monitor-runner.mjs';

const terminal=['heartbeat.json','snapshot.json','hold.json','events.json'];
const keys=[...terminal,'publication.json','runner.lock'];
const readState=backend=>new Map(keys.filter(key=>backend.has(key)).map(key=>[key,backend.read(key)]));
const tag=(key,body)=>createHmac('sha256',key).update(body).digest();

// A stop can drain the current owner while admission is disabled. A new arm,
// another slot, or any change to the release or durable records fences it out.
function fingerprint(context,schedule,records) {
 const {manifestHash,baselineHash}=context;
 const {epoch,nextDue,attempts}=schedule;
 return createHash('sha256').update(JSON.stringify([manifestHash,baselineHash,epoch,nextDue,attempts,
  ...keys.map(key=>records.get(key)??null)])).digest('hex');
}

// Give the existing runner a private write buffer. The real owner lock and
// checking state must be durable before a single chain read. After that point
// the collecting instance must never need its own storage again.
export async function prepareCompletion(context,schedule,storage,saveOwner,hooks) {
 const durable=context.stateBackend;
 const secret=randomBytes(32).toString('hex');
 let initial,records,usage;
 const buffer={
  has:name=>records.has(name),
  read(name){if(!records.has(name))throw Error('missing monitor record');return records.get(name);},
  write(name,bytes){records.set(name,bytes);},
  remove(name,force){if(!records.delete(name)&&!force)throw Error('missing monitor record');},
  acquire(name,bytes){
   if(!durable.acquire(name,bytes))return false;
   // Acquire before reading any prior records, just as the filesystem runner does.
   initial=readState(durable);records=new Map(initial);return true;
  },
  release(name,token){
   if(name!=='runner.lock'||JSON.parse(buffer.read(name)).token!==token)throw Error('monitor lock owner mismatch');
   records.delete(name);
  },
 };
 await runMonitorOnce({...context,stateBackend:buffer},{
  now:hooks.now,collect:()=>hooks.collect(context,value=>{usage=value;}),
  afterCheckingPublished:async()=>{
   // Don't roll back the owner lock if publishing checking fails.
   await storage.sync();
   storage.transactionSync(()=>{
    if(fingerprint(context,schedule,initial)!==fingerprint(context,schedule,readState(durable)))throw Error('monitor state changed before checking');
    for(const name of ['hold.json','heartbeat.json'])if(initial.get(name)!==records.get(name))durable.write(name,records.get(name));
    const started=Date.parse(JSON.parse(buffer.read('runner.lock')).startedAt);
    saveOwner({version:1,secret,fingerprint:fingerprint(context,schedule,records),deadline:started+context.baseline.policy.runTimeoutMs});
   });
   await storage.sync();
  },
 });
 if(records.has('runner.lock')||records.has('publication.json'))throw Error('incomplete monitor publication');
 // The provider read binding sees the lock token. Only the original invocation
 // and private monitor metadata have this one-use key. Bind the entire result.
 const body=JSON.stringify({records:Object.fromEntries(records),usage});
 return {body,tag:tag(secret,body).toString('hex')};
}

// Called synchronously inside the receiving instance's SQLite transaction.
// A rejected packet changes nothing. Storage failures roll back to checking.
export function acceptCompletion(context,schedule,owner,packet,now) {
 if(owner?.version!==1||typeof schedule?.enabled!=='boolean'||typeof packet?.body!=='string'||!/^[0-9a-f]{64}$/.test(packet.tag??'')||
  !timingSafeEqual(tag(owner.secret,packet.body),Buffer.from(packet.tag,'hex')))return null;
 const durable=context.stateBackend,prior=readState(durable);
 if(owner.fingerprint!==fingerprint(context,schedule,prior))return null;
 const {records,usage}=JSON.parse(packet.body);
 const lock=JSON.parse(prior.get('runner.lock')),checking=JSON.parse(prior.get('heartbeat.json'));
 const result=JSON.parse(records['heartbeat.json']);
 const started=Date.parse(lock.startedAt),completed=Date.parse(result.completedAt);
 if(checking.status!=='checking'||result.runId!==checking.runId||checking.startedAt!==lock.startedAt||
  result.startedAt!==lock.startedAt||!(started<=completed&&completed<=now))return null;
 // The runner emits CHECK_TIMEOUT only after its deadline. A still-armed
 // owner can latch this failure, but never make a late sample available for
 // acknowledgement or change an expired, stopped operator export.
 const {runTimeoutMs,maxHeartbeatAgeMs}=context.baseline.policy;
 const timeout=schedule.enabled&&result.hold===true&&result.checks?.snapshotHealthy===false&&result.alerts.some(a=>a.code==='CHECK_TIMEOUT');
 if(now-started>(timeout?maxHeartbeatAgeMs:runTimeoutMs))return null;
 if(prior.has('hold.json')&&prior.get('hold.json')!==records['hold.json'])return null;
 for(const name of terminal)if(prior.get(name)!==records[name])durable.write(name,records[name]);
 durable.remove('publication.json',true);
 durable.release('runner.lock',lock.token);
 if(result.hold!==durable.has('hold.json')||(result.ok&&!heartbeatStatus(context,now).ok))throw Error('invalid monitor completion');
 return {result,usage};
}
