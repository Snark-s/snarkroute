import type { InventoryTool, Source, UpstreamCheck } from "./types";
const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
export function matchUpstream(host: InventoryTool, candidate: string, sources: Source[], checkedAt: string, version: string | null, error?: string): UpstreamCheck {
  const needle = normalize(candidate);
  const base: UpstreamCheck = {toolId:host.id,name:host.name,url:host.upstreamUrl!,version,checkedAt,status:"unknown",evidence:[],...(error?{error}:{})};
  if (needle.length < 5) return base;
  const matches = sources.flatMap(source => source.text.split(/\n|[.!?;](?=\s)/).filter(line => normalize(line).includes(needle)).slice(0,5).map(line=>({source,line:line.slice(0,600)})));
  // A request or issue is never a release announcement. Negation and speculative wording fail closed.
  const negative = /\b(not|no|without|unsupported|cannot|can't|missing|waiting|request|wish|hope|would|could|might|maybe)\b/i;
  const planned = /\b(planned|roadmap|coming soon|will support|in development|upcoming)\b/i;
  const positive = /\b(supports|supported|added support|now supports|available|integrated|released|ships with)\b/i;
  const docs = matches.filter(m => ["readme","document","releases"].includes(m.source.kind) && !negative.test(m.line));
  const supported = docs.find(m=>positive.test(m.line)&&!planned.test(m.line));
  const announced = docs.find(m=>planned.test(m.line));
  const discussed = matches.find(m=>m.source.kind==="issues");
  const selected = supported ?? announced ?? discussed;
  if(selected) base.status = supported?"supported":announced?"announced":"discussed";
  const evidence = selected ? [selected,...matches.filter(m=>m!==selected).slice(0,2)] : matches.slice(0,3);
  base.evidence=evidence.map(m=>({url:m.source.url,quote:m.line,title:m.source.title}));
  return base;
}
export function upstreamChanges(before: UpstreamCheck[] | undefined, after: UpstreamCheck[]): string[] {
  if(!before) return [];
  return after.flatMap(next=>{
    const old=before.find(item=>item.toolId===next.toolId);
    if(!old || next.error || old.status===next.status) return [];
    return [`Поддержка в ${next.name}: ${old.status} → ${next.status}. Проверьте первоисточник.`];
  });
}
