import { readFileSync } from "node:fs";
const html = readFileSync("index.html", "utf8");
const queueLine = "else if(category==='last')filtered.filter(row=>!discoveryNormalizeImageUrl(row.image_url)&&!discoveryTokenImageCache.has(row.mint)).slice(0,15).forEach(row=>queueDiscoveryNarrative(row.mint));";
if (!html.includes(queueLine)) throw new Error("Last Chance missing-image fallback queue is not wired");
const scripts = [...html.matchAll(/<script\\b[^>]*>([\\s\\S]*?)<\\/script>/gi)].map(match => match[1]).filter(source => source.trim());
for (const [index, source] of scripts.entries()) {
  try { new Function(source); }
  catch (error) { throw new Error("Inline script " + (index + 1) + " failed syntax validation: " + error.message); }
}
console.log("Last Chance missing-image queue present; " + scripts.length + " inline scripts parse successfully.");
