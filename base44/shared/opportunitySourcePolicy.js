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
 return (isSpecificSource(record?.apply_url) && canonicalOpportunityUrl(record.apply_url)) || (isSpecificSource(record?.source_url) && canonicalOpportunityUrl(record.source_url)) || "";
}
export function contextualEvidence(html, title, locality = "") {
 const plain = String(html).replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi," ").replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi," ").replace(/<(nav|footer|header)\b[^>]*>[\s\S]*?<\/\1>/gi," ").replace(/<[^>]*>/g," ").replace(/&(?:nbsp|amp|quot);/gi," ").toLowerCase().replace(/\s+/g," ");
 if (/this (job(?: posting)?|position|listing|opportunity|posting) (is |has been |has )?(no longer available|closed|filled|expired)|applications? (are|is) (now )?closed|no longer accepting applications|posting has expired|(?:job|position) not found/.test(plain)) return false;
 const words = String(title || "").toLowerCase().match(/[a-z0-9]{4,}/g) || [];
 const cleanTitle = String(title || "").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
 const cleanPlain = plain.replace(/[^a-z0-9]+/g," ");
 if (!words.length || !cleanPlain.includes(cleanTitle)) return false;
 if (locality) {
   const cities = String(locality).toLowerCase().match(/hampton roads|virginia beach|norfolk|chesapeake|portsmouth|suffolk|newport news|hampton|poquoson|yorktown|williamsburg|smithfield|isle of wight/g) || [];
   if (cities.length ? !cities.some(city => plain.includes(city)) : !/\b(remote|online|virtual|nationwide)\b/.test(plain)) return false;
 }
 return true;
}
export function isSpecificSource(value) {
 const safe = safeOpportunityUrl(value);
 if (!safe) return false;
 const u = new URL(safe);
 const path=u.pathname.toLowerCase();
 if (/(?:^|\/)(?:signup|register|login|search|mystery-shopping|categories|locations)(?:\/|$)/.test(path)) return false;
 return u.searchParams.has("jobId") || /(?:\d{3,}|[a-f0-9]{8}-[a-f0-9]{4}|\/(?:job|jobs|posting|postings|study|studies|paid-studies)\/[^/]+\/[^/]+)/i.test(path) || (u.hostname === "jobs.lever.co" && u.pathname.split("/").filter(Boolean).length >= 2);
}

// Distinct apply URLs must be linked directly from the verified listing.
export function listingLinksTo(html, source, apply) {
 const target = canonicalOpportunityUrl(apply);
 if (!target) return false;
 if (canonicalOpportunityUrl(source) === target) return true;
 const body = String(html || "").replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi," ").replace(/<(nav|footer|header)\b[^>]*>[\s\S]*?<\/\1>/gi," ");
 for (const m of body.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["']/gi)) {
  try { if (canonicalOpportunityUrl(new URL(m[1].replace(/&amp;/gi,"&"), source).toString()) === target) return true; } catch {}
 }
 return false;
}
