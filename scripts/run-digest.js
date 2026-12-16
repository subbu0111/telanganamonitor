/**
 * TelanganaMonitor — Daily Digest Generator
 * Runs via GitHub Actions at 7 AM IST, consolidates previous day's Executive Summaries
 * 
 * Usage: OPENROUTER_API_KEY=sk-xxx node scripts/run-digest.js
 */

const fs = require('fs');
const path = require('path');

const API_KEY = process.env.OPENROUTER_API_KEY;
const DATA_DIR = path.join(__dirname, '..', 'data');
const SUMMARIES_FILE = path.join(DATA_DIR, 'executive_summaries.json');
const DIGESTS_FILE = path.join(DATA_DIR, 'daily_digests.json');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

function log(msg) {
  const ts = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
  console.log(`[${ts}] ${msg}`);
}

function readJSON(fp) {
  if (!fs.existsSync(fp)) return [];
  const data=JSON.parse(fs.readFileSync(fp,'utf-8'));
  if(!Array.isArray(data)) throw Error('Expected a JSON array: '+path.basename(fp));
  return data;
}

function writeJSON(fp, data) {
  const tmp=fp+'.tmp-'+process.pid;
  fs.writeFileSync(tmp,JSON.stringify(data,null,2),'utf-8');
  fs.renameSync(tmp,fp);
}

function clean(html) {
  return html.replace(/\x60{3}(?:html)?/gi,'').replace(/<(?!\/?(?:h3|p|ul|li|strong|br)>)/gi,'&lt;');
}

const {slotHours,slotFor}=require('./snapshot-schedule');
const SHIFT=19800000, DAY=86400000;
const asText=s=>String(s??'').replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim();
const safe=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const stamp=ms=>new Date(ms).toLocaleString('en-IN',{timeZone:'Asia/Kolkata'});

function archivedGaps(summaries,history,now,before){
  const since=new Date(now.getTime()+SHIFT-7*DAY).toISOString().slice(0,10);
  const saved=new Set(history.map(d=>d.date)), dates=new Map();
  for(const s of summaries){
    const at=Date.parse(s.timestamp), content=asText(s.executiveSummary);
    if(!Number.isFinite(at)||at>now.getTime()||s.feed||!content)continue;
    const local=new Date(at+SHIFT),date=local.toISOString().slice(0,10);
    if(date<since||date>=before||saved.has(date))continue;
    const entry=slotFor(at);
    if(!entry)continue;
    if(!dates.has(date))dates.set(date,new Map());
    const slots=dates.get(date), slot=entry.hour, prior=slots.get(slot);
    if(!prior||(prior.fallback&&!s.fallback)||(!!prior.fallback===!!s.fallback&&at<prior.at))slots.set(slot,{at,content,fallback:s.fallback});
  }
  return [...dates.keys()].sort().slice(0,2).map(date=>{
    const rows=[...dates.get(date).values()].sort((a,b)=>a.at-b.at), n=rows.length;
    const expected=slotHours(date).length;
    return {date,partial:n<expected,generatedAt:now.toISOString(),generatedAtIST:stamp(now),
      digest:'<h3>Recovered from archived snapshots</h3><p><strong>Coverage: '+n+'/'+expected+' IST slots'+(n<expected?' · Partial day':'')+'</strong>. Missing intervals were not reconstructed.</p><ul>'+rows.map(r=>'<li><strong>'+safe(stamp(r.at))+' IST'+(r.fallback?' · Fallback':'')+'</strong> '+safe(r.content)+'</li>').join('')+'</ul>',
      summaryCount:n,dataRange:{firstSnapshot:stamp(rows[0].at),lastSnapshot:stamp(rows.at(-1).at)},source:'archive-catch-up'};
  });
}

async function main() {
  log('📰 GitHub Actions: Generating Daily Digest...');



  const summaries = readJSON(SUMMARIES_FILE);
  if (!summaries.length) {
    log('No summaries found. Skipping digest.');
    process.exit(0);
  }

  // Get yesterday's date in IST
  const now = new Date();
  const istOffset = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(now.getTime() + istOffset);
  const yesterday = new Date(istNow);
  yesterday.setUTCDate(yesterday.getUTCDate() - 1);
  let reportDate = yesterday.toISOString().split('T')[0];

  const history=readJSON(DIGESTS_FILE), archiveOnly=process.argv.includes('--archive-only');
  const gaps=archivedGaps(summaries,history,now,archiveOnly?istNow.toISOString().slice(0,10):reportDate);
  if(gaps.length){
    writeJSON(DIGESTS_FILE,history.concat(gaps).sort((a,b)=>a.date.localeCompare(b.date)));
    log('Recovered archived digest dates: '+gaps.map(x=>x.date).join(', '));
  }
  if(archiveOnly)return;

  // Filter yesterday's summaries
  const forDate = () => summaries.filter(s => {
    const t=Date.parse(s.timestamp);
    if(!Number.isFinite(t)||!slotFor(t)||s.feed||!asText(s.executiveSummary))return false;
    const sDate = new Date(t+istOffset);
    return sDate.toISOString().split('T')[0] === reportDate;
  });

  let daySummaries = forDate();
  let partial = !daySummaries.length && process.env.GITHUB_EVENT_NAME === 'workflow_dispatch';
  if (partial) {
    reportDate = istNow.toISOString().slice(0,10);
    daySummaries = forDate();
  }
  if (!daySummaries.length) {
    log(`No summaries for ${reportDate}. Skipping.`);
    process.exit(0);
  }

  const slots = new Set(daySummaries.map(s=>slotFor(Date.parse(s.timestamp))?.hour).filter(h=>h!==undefined));
  const expectedSlots=slotHours(reportDate).length;
  partial = partial || slots.size < expectedSlots;
  log(`Found ${daySummaries.length} summaries for ${reportDate}`);

  // Build prompt
  const summaryTexts = daySummaries.map((s, i) => {
    return `[${s.timestampIST}]\n${s.executiveSummary.replace(/<[^>]*>/g, '').trim()}`;
  }).join('\n\n---\n\n');

  const firstSnap = daySummaries[0].dataSnapshot || {};
  const lastSnap = daySummaries[daySummaries.length - 1].dataSnapshot || {};

  const prompt = `Use only observed facts. Do not infer trends or changes from a single snapshot. ${partial ? "This is a partial day. Do not claim full day coverage." : ""} You are a senior intelligence editor for the Government of Telangana. Below are ${daySummaries.length} Executive Summaries captured throughout ${reportDate} (scheduled IST windows: ${slotHours(reportDate).map(h=>String(h).padStart(2,'0')+':00').join(', ')}, actual timestamps below).

Produce a consolidated "DAILY INTELLIGENCE DIGEST" for the Chief Minister's morning briefing.

DATA CONTEXT:
- Morning: ${firstSnap.temperature}, ${firstSnap.weatherDesc}, AQI ${firstSnap.aqi}
- Evening: ${lastSnap.temperature}, ${lastSnap.weatherDesc}, AQI ${lastSnap.aqi}
- Gold: ${lastSnap.goldSource ? lastSnap.goldPerGram : 'not verified'}
- News tracked: ${lastSnap.newsCount}+ items

EXECUTIVE SUMMARIES:
${summaryTexts}

Produce in clean HTML (<h3>, <p>, <ul>, <li>, <strong> tags only):

1. <h3>🌅 Daily Overview — ${reportDate}</h3> — 4-5 lines on overall state. Dominant themes? Escalations?

2. <h3>📊 Key Developments</h3> — Top 5-7 significant events with context.

3. <h3>📈 Trend Analysis</h3> — How did the situation evolve? Patterns? Shifts?

4. <h3>⚠️ Unresolved Issues</h3> — Items needing continued monitoring.

5. <h3>📋 Action Items for Today</h3> — 3-5 actionable items based on yesterday's intelligence.

Keep tone authoritative, concise, governance-focused.`;

  let digest;
  try {
  if (!API_KEY) throw Error("Missing key");
  const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    signal: AbortSignal.timeout(90000),
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + API_KEY,
      'HTTP-Referer': 'https://github.com/subbu0111/telanganamonitor',
      'X-Title': 'TelanganaMonitor Daily Digest'
    },
    body: JSON.stringify({
      model: process.env.OPENROUTER_MODEL || 'openrouter/free',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.5,
      max_tokens: 3000
    })
  });

  const data = await response.json();
  if (data.error) throw new Error(data.error.message);

  digest = data.choices?.[0]?.message?.content;
  if (!digest) throw new Error('Empty response');

  digest = clean(digest);
  } catch(e) {
    log('AI unavailable, consolidating snapshots');
    const titles=[...new Set(daySummaries.flatMap(s=>s.dataSnapshot?.topHeadlines||[]))];
    digest='<h3>Daily snapshot roundup · AI unavailable</h3>'+(titles.length?
      '<ul>'+titles.map(t=>'<li>'+String(t).replaceAll('&','&amp;').replaceAll('<','&lt;')+'</li>').join('')+'</ul>':
      clean(daySummaries.at(-1).executiveSummary));
  }
  // Save digest
  const existing = readJSON(DIGESTS_FILE);
  if (partial && existing.some(d=>d.date===reportDate && !d.partial)) return;
  let digests = existing.filter(d=>d.date!==reportDate);
  digests.push({
    partial,
    date: reportDate,
    generatedAt: now.toISOString(),
    generatedAtIST: now.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
    digest: (partial ? '<p><strong>Partial day · '+reportDate+' IST · '+daySummaries.length+' snapshot(s)</strong></p>' : '') + digest,
    summaryCount: daySummaries.length,
    dataRange: {
      firstSnapshot: daySummaries[0].timestampIST,
      lastSnapshot: daySummaries[daySummaries.length - 1].timestampIST
    }
  });

  // Keep last 90 days
  const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  digests = digests.filter(d => new Date(d.date) >= cutoff);

  writeJSON(DIGESTS_FILE, digests);
  log(`✅ Daily Digest for ${reportDate} saved! (${daySummaries.length} summaries consolidated)`);
}

module.exports={archivedGaps};
if(require.main===module)main().catch(e => { console.error('Fatal:', e); process.exit(1); });
