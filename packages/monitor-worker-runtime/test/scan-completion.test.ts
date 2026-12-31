import {createHash} from 'node:crypto';
import {env} from 'cloudflare:workers';
import {abortAllDurableObjects,evictDurableObject,runDurableObjectAlarm,runInDurableObject} from 'cloudflare:test';
import {expect,it} from 'vitest';
import type {TestMonitorDO} from './fixtures/worker.mjs';

const get=(name:string)=>env.MONITOR.getByName(name);
type Monitor=ReturnType<typeof get>;
type Packet={body:string,tag:string};
const digest=(bytes:string)=>createHash('sha256').update(bytes).digest('hex');
const superseded={skipped:'superseded'};
async function start(name:string){
 const monitor=get(name);await monitor.setup();await monitor.arm();return monitor;
}
async function inventory(m:Monitor){
 const view=await m.admissionState();
 return Object.fromEntries(view.records.map((r:{name:string,bytes:string})=>[r.name,r.bytes]));
}
// Hold just the outgoing message. No durable state is copied to a replacement
// object and no second run is started to manufacture a completion.
async function capture(m:Monitor):Promise<Packet>{
 await m.advance();
 return runInDurableObject<TestMonitorDO,Packet>(m,async instance=>{
  const submit=instance.submitCompletion;
  let captured:Packet|undefined;
  instance.submitCompletion=async(packet:Packet)=>{captured=packet;return {skipped:'captured'};};
  try{await instance.step();}finally{instance.submitCompletion=submit;}
  if(!captured)throw Error('no scan completion');
  return captured;
 });
}

it('runs the private self-RPC from an existing alarm without an epoch and closes its session',async()=>{
 const m=await start('alarm-rpc');
 await runInDurableObject<TestMonitorDO,void>(m,instance=>{
  const {nextDue,enabled,attempts}=instance.readMeta('schedule');
  expect(nextDue).toBe(instance.hooks.now()+60000);
  instance.writeMeta('schedule',{nextDue,enabled,attempts});
 });
 await evictDurableObject(m);
 await m.advance();
 expect(await runDurableObjectAlarm(m)).toBe(true);
 await evictDurableObject(m);
 expect((await m.status()).ok).toBe(true);
 const state=await m.inspect();
 expect(state.collections).toBe(1);expect(state.alarm).toBe(state.schedule.nextDue);
});

it('commits exactly the original result after replacement and ignores duplicate delivery',async()=>{
 const name='replaced';
 let m=await start(name);
 await runInDurableObject<TestMonitorDO,void>(m,instance=>{
  const collect=instance.hooks.collect;
  instance.hooks.collect=async(_context?:unknown,usage?:(value:object)=>void)=>{
   const snapshot=await collect();usage?.({requestedReads:17});return snapshot;
  };
 });
 const packet=await capture(m);
 const before=await inventory(m),checking=JSON.parse(before['heartbeat.json']);
 expect(checking.status).toBe('checking');expect(before['runner.lock']).toBeTruthy();
 expect(await m.usage()).toBeNull();
 await evictDurableObject(m);m=get(name);
 expect((await m.status()).hold).toBe(true);
 const results=await Promise.all([m.completeScan(packet),m.completeScan(packet)]);
 expect(results).toContainEqual(superseded);
 expect((await m.status()).runId).toBe(checking.runId);
 const committed=await inventory(m);
 expect(committed['runner.lock']).toBeUndefined();expect(committed['publication.json']).toBeUndefined();
 expect(JSON.parse(committed['events.json'])).toHaveLength(1);
 expect(await m.usage()).toEqual({requestedReads:17});
 expect(await m.completeScan(packet)).toEqual(superseded);
 expect(await inventory(m)).toEqual(committed);
 expect(await m.inspect()).toMatchObject({collections:1,sent:[expect.any(String)]});
});

it('cannot combine owners, terminal records, or slots even at an identical start time',async()=>{
 const a=await start('mix-a'),b=await start('mix-b');
 const one=await capture(a),two=await capture(b);
 const before=await inventory(a);
 for(const forged of [two,{...one,body:two.body},{...one,body:one.body+' '},{...one,tag:'0'.repeat(64)}]){
  expect(await a.completeScan(forged)).toEqual(superseded);
 }
 expect(await inventory(a)).toEqual(before);
 await a.completeScan(one);
 const next=await capture(a);
 expect(await a.completeScan(one)).toEqual(superseded);
 expect((await a.status()).hold).toBe(true);
 await a.completeScan(next);expect((await a.status()).ok).toBe(true);
});

it('rejects a changed record underneath an otherwise valid completion',async()=>{
 const m=await start('changed');
 await m.advance();await m.fire();
 const packet=await capture(m);
 await runInDurableObject<TestMonitorDO,void>(m,async instance=>{
  const state=instance.backend;
  for(const name of ['runner.lock','heartbeat.json','snapshot.json','events.json','publication.json','hold.json']){
   const prior=state.has(name)?state.read(name):null;
   state.write(name,prior===null?'{}':prior+' ');
   expect(await instance.completeScan(packet)).toEqual(superseded);
   expect(state.has('runner.lock')).toBe(true);
   if(prior===null)state.remove(name,true);else state.write(name,prior);
  }
 });
 await m.completeScan(packet);expect((await m.status()).ok).toBe(true);
});

it('holds an overdue completion through explicit lock recovery and matching acknowledgement',async()=>{
 const m=await start('late');const packet=await capture(m);
 await m.advance(5001);
 expect(await m.completeScan(packet)).toEqual(superseded);
 expect(await m.watchdog()).toMatchObject({notification:{codes:['MONITOR_INTERRUPTED']}});
 await m.stop();
 const hash=digest((await inventory(m))['runner.lock']);
 const recovered=await m.recoverInterrupted(hash);
 expect(await m.completeScan(packet)).toEqual(superseded);
 await m.arm();await m.advance();await m.fire();
 expect((await m.status()).hold).toBe(true);
 await m.acknowledge(recovered.incidentId);
 expect(await m.completeScan(packet)).toEqual(superseded);
 expect((await m.status()).ok).toBe(true);
});

it('drains an owner after stop without restoring alarms, notifications, or admission',async()=>{
 const m=await start('stopped');const packet=await capture(m);
 await evictDurableObject(m);await m.stop();
 expect((await m.attempt('exportState')).error).toMatch(/stop and drain/);
 expect(await m.completeScan(packet)).toMatchObject({notification:{reason:'checks-disabled'}});
 expect(await m.inspect()).toMatchObject({alarm:null,sent:[],schedule:{enabled:false}});
 expect((await m.exportState()).status).toMatchObject({hold:true,reason:'checks-disabled'});
});

it('does not let an old owner publish after stop and re-arm at the same timestamp',async()=>{
 const m=await start('rearmed');const packet=await capture(m);
 const before=await inventory(m);
 await m.stop();const schedule=await m.arm();
 expect(await m.completeScan(packet)).toEqual(superseded);
 expect(await inventory(m)).toEqual(before);
 expect((await m.inspect()).alarm).toBe(schedule.nextDue);
});

it('retains the original lock when the collector itself is forcibly aborted',async()=>{
 const name='killed';
 let m=await start(name);await m.advance();
 await runInDurableObject<TestMonitorDO,void>(m,instance=>{
  instance.hooks.collect=async()=>{
   instance.writeMeta('collections',1);
   await new Promise(resolve=>setTimeout(resolve,10000));throw Error('did not abort');
  };
 });
 const running=m.fire().then(()=>false,()=>true);
 await expect.poll(async()=>(await m.inspect()).collections).toBe(1);
 expect(JSON.parse((await inventory(m))['heartbeat.json']).status).toBe('checking');
 await abortAllDurableObjects();
 expect(await running).toBe(true);m=get(name);
 const old=await inventory(m);
 expect(old['runner.lock']).toBeTruthy();expect((await m.status()).hold).toBe(true);
 await m.advance();expect(await m.fire()).toEqual({skipped:'locked'});
 expect(await inventory(m)).toEqual(old);
 expect((await m.inspect()).sent).toEqual([expect.stringContaining('MONITOR_INTERRUPTED')]);
 expect(await m.watchdog()).toMatchObject({notification:{reason:'unchanged'}});
});

it('does not roll back the owner on a failed checking write or expose the last green result',async()=>{
 const m=await start('checking-write');await m.advance();await m.fire();await m.advance();
 await runInDurableObject<TestMonitorDO,void>(m,async instance=>{
  const write=instance.writeMeta;
  instance.writeMeta=(name:string,value:unknown)=>{if(name==='scanOwner')throw Error('checking failed');write(name,value);};
  try{await expect(instance.step()).rejects.toThrow('checking failed');}finally{instance.writeMeta=write;}
 });
 await evictDurableObject(m);
 const records=await inventory(m);
 expect(records['runner.lock']).toBeTruthy();expect(JSON.parse(records['heartbeat.json']).ok).toBe(true);
 expect((await m.status()).hold).toBe(true);expect((await m.inspect()).collections).toBe(1);
});

it('rolls back the entire terminal write on a storage fault and preserves the original incident',async()=>{
 const m=await start('finish-write');await m.mode('failure');await m.advance();await m.fire();
 const incident=await m.incident();await m.mode('healthy');
 const packet=await capture(m),before=await inventory(m);
 await runInDurableObject<TestMonitorDO,void>(m,async instance=>{
  const write=instance.writeMeta;
  instance.writeMeta=(name:string,value:unknown)=>{if(name==='scanOwner'&&value===null)throw Error('commit failed');write(name,value);};
  try{await expect(instance.completeScan(packet)).rejects.toThrow('commit failed');}finally{instance.writeMeta=write;}
 });
 await evictDurableObject(m);expect(await inventory(m)).toEqual(before);
 await m.completeScan(packet);expect((await m.status()).hold).toBe(true);
 expect(await m.incident()).toBe(incident);
 await m.acknowledge(incident);expect((await m.status()).ok).toBe(true);
});

it('rechecks freshness on arrival even if the original sample was healthy',async()=>{
 const m=await start('stale-block');
 await runInDurableObject<TestMonitorDO,void>(m,instance=>{
  const collect=instance.hooks.collect;
  instance.hooks.collect=async()=>{
   const snapshot=await collect();
   snapshot.observedAt.timestamp=String(Number(snapshot.observedAt.timestamp)-119);
   return snapshot;
  };
 });
 const packet=await capture(m);
 expect(JSON.parse(JSON.parse(packet.body).records['heartbeat.json']).ok).toBe(true);
 await m.advance(2000); // Now older than maxBlockAgeSeconds but within runTimeoutMs.
 expect((await m.attempt('completeScan',packet)).error).toMatch(/invalid monitor completion/);
 expect((await inventory(m))['runner.lock']).toBeTruthy();
 expect((await m.status()).hold).toBe(true);
});

it('keeps canonical head regression checks across replacement',async()=>{
 const m=await start('head-change');await m.advance();await m.fire();
 await runInDurableObject<TestMonitorDO,void>(m,instance=>{
  const collect=instance.hooks.collect;
  instance.hooks.collect=async()=>{
   const snapshot=await collect();
   snapshot.observedAt.blockHash='0x'+'a'.repeat(64);return snapshot;
  };
 });
 const packet=await capture(m);await evictDurableObject(m);
 await m.completeScan(packet);
 expect((await m.status()).hold).toBe(true);
 const hold=JSON.parse((await inventory(m))['hold.json']);
 expect(hold.alerts).toContainEqual(expect.objectContaining({code:'CANONICAL_HEAD_CHANGED'}));
});

it('cannot modify a stopped export with an overdue timeout result',async()=>{
 const m=await start('stopped-timeout');await m.scanDuration(5001);
 const packet=await capture(m);await m.stop();
 const before=await m.exportState();
 expect(await m.completeScan(packet)).toEqual(superseded);
 expect(await m.exportState()).toEqual(before);
});

it('retries identical bytes once on a fresh stub when the commit reply is lost',async()=>{
 const m=await start('lost-reply');await m.advance();
 const submitted:Packet[]=[];
 await runInDurableObject<TestMonitorDO,void>(m,async instance=>{
  const namespace=instance.namespace;
  let stubs=0;
  instance.namespace={get(id:DurableObjectId){
   stubs++;
   const actual=namespace.get(id);
   return {async completeScan(packet:Packet){
    submitted.push(packet);
    const receipt=await actual.completeScan(packet);
    if(stubs===1){receipt[Symbol.dispose]?.();throw Object.assign(Error('lost reply'),{retryable:true});}
    return receipt;
   }};
  }};
  try{await instance.step();}finally{instance.namespace=namespace;}
  expect(stubs).toBe(2);
 });
 expect(submitted).toHaveLength(2);expect(submitted[0]).toEqual(submitted[1]);
 expect(await m.inspect()).toMatchObject({collections:1,sent:[expect.any(String)]});
 expect(JSON.parse((await inventory(m))['events.json'])).toHaveLength(1);
 expect((await m.status()).ok).toBe(true);
});

it('does not retry overloaded completion RPCs or drop the original owner',async()=>{
 const m=await start('overloaded');await m.advance();
 await runInDurableObject<TestMonitorDO,void>(m,async instance=>{
  const namespace=instance.namespace;
  let stubs=0;
  instance.namespace={get(){
   stubs++;
   return {async completeScan(){throw Object.assign(Error('overloaded'),{retryable:true,overloaded:true});}};
  }};
  try{await expect(instance.step()).rejects.toThrow('overloaded');}finally{instance.namespace=namespace;}
  expect(stubs).toBe(1);
 });
 expect((await inventory(m))['runner.lock']).toBeTruthy();
 expect((await m.status()).hold).toBe(true);
});
