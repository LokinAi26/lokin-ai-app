import { Actor, ActorError } from "base44:runtime/actors";
import { candidateKey, safeOpportunityUrl } from "../../shared/opportunitySourcePolicy.js";
// Exactly one trusted room ID is chosen by backend callers. Serialize the lookup
// and mutation in the room; verification happens outside the writer.
export default class OpportunityWriter extends Actor {
 static callable = ["upsert", "renew"];
 queue = Promise.resolve();
 handleConnect(conn) { conn.reject(4003,"No socket interface"); }
 serial(fn) {
   const task = this.queue.then(fn,fn);
   this.queue = task.catch(() => {});
   return task;
 }
 async upsert(record, { identity }) {
  if (identity.type !== "service") throw new ActorError(403,"Service only");
  return this.serial(async () => {
   const key = candidateKey(record);
   if (!key || !safeOpportunityUrl(record.apply_url) || !record.title || !record.company || record.live_status !== "live") throw new ActorError(400,"Invalid verified candidate");
   const entity = this.client.asServiceRole.entities.OpportunityScan;
   const rows = await entity.filter({$or:[{canonical_key:key},{source_url:record.source_url},{apply_url:record.apply_url}]}, "created_date", 50);
   const existing = Array.isArray(rows) ? rows : rows.items || [];
   // Older listings can lack the key; preserve the earliest exact source match.
   const match = existing.find(r => candidateKey(r) === key || r.canonical_key === key);
   if (match) {
     const updated = await entity.update(match.id,{...record,canonical_key:key,is_new:false});
     return {id:updated?.id || match.id, created:false};
   }
   const created = await entity.create({...record,canonical_key:key,is_new:true});
   if (!created?.id) throw new Error("Missing create receipt");
   return {id:created.id,created:true};
  });
 }
 async renew(args, { identity }) {
  if (identity.type !== "service") throw new ActorError(403,"Service only");
  return this.serial(async () => {
    const entity = this.client.asServiceRole.entities.OpportunityScan;
    const record = await entity.get(args.id);
    if (!record || candidateKey(record) !== args.key || record.verified_at !== args.previous_verified_at) return {updated:false,reason:"changed"};
    await entity.update(record.id,{verified_at:args.verified_at, retrieved_at:args.verified_at, expires_at:args.expires_at, scan_date:args.verified_at.slice(0,10),verification_method:"source_content_and_application_link",live_status:"live",is_new:false,canonical_key:args.key});
    return {updated:true,id:record.id};
  });
 }
}
