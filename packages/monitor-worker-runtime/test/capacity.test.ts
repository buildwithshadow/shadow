import {env} from 'cloudflare:workers';
import {evictAllDurableObjects} from 'cloudflare:test';
import {expect,it} from 'vitest';

const get=(name:string)=>env.MONITOR.getByName(name);
type Monitor=ReturnType<typeof get>;
async function start(name:string){
 const monitor=get(name);
 await monitor.setup();
 await monitor.arm();
 return monitor;
}
async function scan(m:Monitor){
 await m.advance();
 return m.fire();
}
async function waitForDelivery(m:Monitor){
 await expect.poll(async()=> (await m.capacity()).state?.delivered).toBe(true);
}

it('warns once at 75 percent, persists across eviction and keeps incident delivery independent',async()=>{
 let m=await start('capacity');
 await m.scanDuration(3749);
 expect((await scan(m)).result.ok).toBe(true);
 const initial=await m.inspect();
 expect(initial.sent).toHaveLength(1);
 expect((await m.capacity()).state).toBeNull();
 await m.scanDuration(3750);
 const cycle=await scan(m);
 expect(cycle.notification).toEqual({sent:false,reason:'unchanged'});
 await waitForDelivery(m);
 const warned=await m.inspect();
 expect(warned.sent).toHaveLength(2);
 expect(warned.sent[1]).toBe('Shadow Arc MAINNET monitor capacity warning\nThe last healthy scan took 3750 ms of its 5000 ms limit. Check RPC latency and prepare a verified history checkpoint renewal. Admission rules are unchanged.');
 expect(warned.notification).toEqual(initial.notification);
 expect(warned.alarm).toBe(warned.schedule.nextDue);
 expect((await m.status()).ok).toBe(true);
 await evictAllDurableObjects();
 m=get('capacity');
 await m.scanDuration(4999);
 await scan(m);
 expect((await m.capacity()).attempts).toBe(1);
 await m.mode('failure');
 expect((await scan(m)).notification).toMatchObject({sent:true,state:'failure'});
 await m.mode('healthy');
 expect((await scan(m)).result.hold).toBe(true);
 expect((await m.acknowledge(await m.incident())).notification).toMatchObject({sent:true,state:'healthy'});
 expect((await m.capacity()).attempts).toBe(1);
});

it('never warns for a failed scan, latched incident, watchdog tick or acknowledgement',async()=>{
 const m=await start('capacity-held');
 await m.scanDuration(5001);
 expect((await scan(m)).result.hold).toBe(true);
 await m.scanDuration(4000);
 expect((await scan(m)).result).toMatchObject({hold:true,checks:{snapshotHealthy:true}});
 await m.watchdog();
 await m.acknowledge(await m.incident());
 expect((await m.capacity()).state).toBeNull();
 await scan(m);
 await waitForDelivery(m);
});

it('throttles failed attempts across eviction and retries a qualifying scan after ten minutes',async()=>{
 let m=await start('capacity-retry');
 await m.scanDuration(4000,'fail');
 expect((await scan(m)).result.ok).toBe(true);
 await expect.poll(async()=> (await m.capacity()).attempts).toBe(1);
 expect((await m.capacity()).state.delivered).toBeUndefined();
 await evictAllDurableObjects();
 m=get('capacity-retry');
 await m.scanDuration(4000);
 for(let i=0;i<9;i++)expect((await scan(m)).result.ok).toBe(true);
 expect((await m.capacity()).attempts).toBe(1);
 await scan(m);
 await waitForDelivery(m);
 expect((await m.capacity()).attempts).toBe(2);
 expect((await m.inspect()).sent).toHaveLength(2);
});

it('a stalled capacity warning cannot hold the next scheduled scan or delay a failure alert',async()=>{
 const m=await start('capacity-stalled');
 await m.scanDuration(4000,'stall');
 expect((await scan(m)).result.ok).toBe(true);
 await expect.poll(async()=> (await m.capacity()).attempts).toBe(1);
 await m.mode('failure');
 expect((await scan(m)).notification).toMatchObject({sent:true,state:'failure'});
 expect((await m.inspect()).collections).toBe(2);
 expect((await m.capacity()).state.delivered).toBeUndefined();
},3000);
