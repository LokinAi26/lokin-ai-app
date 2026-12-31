// Shared source policy. Only exact curated public recruitment hosts may be fetched.
// No arbitrary domains, redirects, credentials, or IP literals; unknown hosts queue for review.
export const TRUSTED_HOSTS = new Set([
 "jobs.dayforcehcm.com","jobs.lever.co","jobs.smartrecruiters.com","careers.labcorp.com",
 "labcorp.wd1.myworkdayjobs.com","lkqcorp.wd5.myworkdayjobs.com","www.jobs.lkqcorp.com",
 "careers.sysco.com","workforcenow.adp.com","famcologistics.breezy.hr","a1shippingllc.com",
 "careers.mmr-research.com","news.vt.edu","virginiatech.qualtrics.com","maxionresearch.com",
 "www.focusgroupplacement.com","app.respondent.io","work.mercor.com","join.curionpanelist.com",
 "www.eastcoastresearch.com","shopper.marketforce.com","www.marketforce.com","www.conferoinc.com",
 "www.bestmark.com","secretshopper.com","www.secretshopper.com"
]);
export function safeOpportunityUrl(value) {
 try {
  const u = new URL(String(value || "").trim());
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443") || !TRUSTED_HOSTS.has(u.hostname.toLowerCase())) return "";
  u.hash = "";
  return u.toString();
 } catch { return ""; }
}
export function canonicalOpportunityUrl(value) {
 const url = safeOpportunityUrl(value);
 if (!url) return "";
 const u = new URL(url);
 for (const key of [...u.searchParams.keys()]) if (/^(utm_.*|gclid|fbclid|referralCode|source)$/i.test(key)) u.searchParams.delete(key);
 u.searchParams.sort();
 if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, "");
 return u.toString();
}
export function candidateKey(record) {
 return canonicalOpportunityUrl(record?.source_url) || canonicalOpportunityUrl(record?.apply_url);
}
export function contextualEvidence(html, title, locality = "") {
 const plain = String(html).replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi," ").replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi," ").replace(/<[^>]*>/g," ").replace(/&(?:nbsp|amp|quot);/gi," ").toLowerCase().replace(/\s+/g," ");
 if (/this (job|position|listing|opportunity) (is |has been )?(no longer available|closed|filled|expired)|applications? (are|is) (now )?closed|(?:job|position) not found/.test(plain)) return false;
 const words = String(title || "").toLowerCase().match(/[a-z0-9]{4,}/g) || [];
 if (!words.length || words.filter(w => plain.includes(w)).length < Math.max(1,Math.ceil(words.length*.8))) return false;
 if (locality) {
   const cities = String(locality).toLowerCase().match(/hampton roads|virginia beach|norfolk|chesapeake|portsmouth|suffolk|newport news|hampton|poquoson|yorktown|williamsburg|smithfield|isle of wight/g) || [];
   if (!cities.some(city => plain.includes(city))) return false;
 }
 return true;
}
export function isSpecificSource(value) {
 const safe = safeOpportunityUrl(value);
 if (!safe) return false;
 const u = new URL(safe);
 return u.pathname.split("/").filter(Boolean).length >= 2 || u.searchParams.has("jobId");
}
