/** Match the production runner's observation scope and policy thresholds. */
export function collectorOptions(context) {
 const {baseline:b}=context;
 const options={manifest:context.manifestPath,
  'warn-before':String(b.policy.warnBeforeSeconds),
  'max-index-lag':String(b.policy.maxIndexLagSeconds),
  'executor-from-block':b.executor.fromBlock};
 if(b.schemaVersion===2)options['public-admission-audit']=true;
 if(context.indexPath)options.index=context.indexPath;
 if(b.approvedHistory){
  options['approved-history']=context.approvedHistoryRuntimeFile??b.approvedHistory.file;
  options['approved-history-digest']=b.approvedHistory.sha256;
 }
 return options;
}

// Only this collector opts in to spacing successful serial reads from the
// socket write. The run deadline also cancels queue waits and retry backoff.
export function monitorReadProvider(transport, signal, diagnostics) {
 return {
  paceFromSend: true,
  signal,
  request(args, {onSent} = {}) {
   diagnostics.requestedReads++;
   if(args.method==='eth_getLogs')diagnostics.logReads++;
   return transport.request(args,{signal,onSent});
  },
 };
}
