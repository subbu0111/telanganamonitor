/**
 * TelanganaMonitor — Standalone AI Analysis Script
 * Runs via GitHub Actions (or locally) to fetch data + generate Executive Summary
 * 
 * Usage: OPENROUTER_API_KEY=sk-xxx node scripts/run-analysis.js
 */

const fs = require('fs');
const path = require('path');

const API_KEY = process.env.OPENROUTER_API_KEY;
const DATA_DIR = path.join(__dirname, '..', 'data');
const SUMMARIES_FILE = path.join(DATA_DIR, 'executive_summaries.json');

// Ensure data directory
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const WMO = {
  0:'Clear Sky',1:'Mainly Clear',2:'Partly Cloudy',3:'Overcast',
  45:'Foggy',48:'Rime Fog',51:'Light Drizzle',53:'Drizzle',55:'Dense Drizzle',
  61:'Slight Rain',63:'Moderate Rain',65:'Heavy Rain',80:'Rain Showers',
  81:'Moderate Showers',82:'Violent Showers',95:'Thunderstorm',
  96:'Thunderstorm+Hail',99:'Severe Thunderstorm'
};

function log(msg) {
  const ts = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
  console.log(`[${ts}] ${msg}`);
}

function readJSON(fp) {
  try { if (fs.existsSync(fp)) return JSON.parse(fs.readFileSync(fp, 'utf-8')); } catch(e) {}
  return [];
}

function writeJSON(fp, data) {
  fs.writeFileSync(fp, JSON.stringify(data, null, 2), 'utf-8');
}

// ── Data Fetchers ──────────────────────────────

async function fetchWeather() {
  try {
    const r = await fetch('https://api.open-meteo.com/v1/forecast?latitude=17.385&longitude=78.4867&current=temperature_2m,relative_humidity_2m,wind_speed_10m,weather_code,uv_index&timezone=Asia%2FKolkata');
    return (await r.json()).current;
  } catch(e) { log('Weather failed: '+e.message); return null; }
}

async function fetchAQI() {
  try {
    const r = await fetch('https://air-quality-api.open-meteo.com/v1/air-quality?latitude=17.385&longitude=78.4867&current=european_aqi,pm2_5,pm10,nitrogen_dioxide,ozone&timezone=Asia%2FKolkata');
    return (await r.json()).current;
  } catch(e) { log('AQI failed: '+e.message); return null; }
}

async function fetchGold() {
  try{
    const [spot,fx]=await Promise.all([
      fetch('https://api.metals.live/v1/spot',{signal:AbortSignal.timeout(9000)}),
      fetch('https://api.frankfurter.app/latest?from=USD&to=INR',{signal:AbortSignal.timeout(9000)})
    ]);
    if(!spot.ok||!fx.ok)return null;
    const [metals,exchange]=await Promise.all([spot.json(),fx.json()]);
    const usd=Number(Array.isArray(metals)?metals.find(x=>x&&x.gold)?.gold:NaN);
    const rate=Number(exchange?.rates?.INR),age=Date.now()-Date.parse(exchange?.date);
    return [usd,rate].every(x=>Number.isFinite(x)&&x>0)&&Number.isFinite(age)&&age>=0&&age<=5*86400000?Math.round(usd*rate/31.1035):null;
  }catch(e){return null;}
}

async function fetchRSS(query) {
  try {
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-IN&gl=IN&ceid=IN:en`;
    let text = '';
    try { text = await (await fetch(url)).text(); } catch(e) {
      try {
        const r = await fetch('https://api.allorigins.win/get?url=' + encodeURIComponent(url));
        text = (await r.json()).contents;
      } catch(e2) { return []; }
    }
    const items = [];
    const re = /<item>([\s\S]*?)<\/item>/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const x = m[1];
      items.push({
        title: ((x.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '').replace(/<!\[CDATA\[|\]\]>/g, '').trim(),
        link: ((x.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || '').trim(),
        pubDate: ((x.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || '').trim(),
        source: ((x.match(/<source[^>]*>([\s\S]*?)<\/source>/) || [])[1] || 'News').replace(/<!\[CDATA\[|\]\]>/g, '').trim()
      });
    }
    return items;
  } catch(e) { return []; }
}

async function fetchNews() {
  try {
    const queries = [
      'Telangana OR Hyderabad latest news today',
      'GHMC OR Cyberabad OR Telangana government OR Revanth Reddy',
      'Hyderabad police OR Telangana crime OR Telangana accident',
      'Hyderabad metro OR Telangana infrastructure OR HMDA OR Musi river'
    ];
    
    // Fetch all queries in parallel
    const results = await Promise.allSettled(queries.map(q => fetchRSS(q)));
    const allItems = [];
    results.forEach(r => {
      if (r.status === 'fulfilled') allItems.push(...r.value);
    });

    // Deduplicate by title
    const seen = new Set();
    const uniqueItems = [];
    allItems.forEach(item => {
      const key = (item.title || '').toLowerCase().trim();
      if (!seen.has(key)) {
        seen.add(key);
        uniqueItems.push(item);
      }
    });

    // Filter by last 24 hours + extra strict keyword check for old news
    const now24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const oldNewsKeywords = ['2 days ago', '3 days ago', '4 days ago', '5 days ago', 'week ago', 'month ago'];
    
    const recentItems = uniqueItems.filter(item => {
      if (!item.pubDate) return false;
      const pd = new Date(item.pubDate);
      const isRecent = !isNaN(pd.getTime()) && pd >= now24h;
      
      // Secondary check: Does the title or source mention it's old?
      const text = (item.title + ' ' + item.source).toLowerCase();
      const mentionsOld = oldNewsKeywords.some(k => text.includes(k));
      
      return isRecent && !mentionsOld;
    });
    
    // Sort by most recent first
    return recentItems.sort((a, b) => new Date(b.pubDate) - new Date(a.pubDate));
  } catch(e) { return []; }
}


// ── AI Analysis ────────────────────────────────

async function runAIAnalysis(weather, aqi, news, gold, attempt) {
  const wCtx = weather
    ? `Temperature: ${weather.temperature_2m}°C, Humidity: ${weather.relative_humidity_2m}%, Wind: ${weather.wind_speed_10m} km/h, Weather: ${WMO[weather.weather_code] || 'Unknown'}`
    : 'No weather data';
  const aCtx = aqi ? `AQI: ${aqi.european_aqi}, PM2.5: ${aqi.pm2_5}, PM10: ${aqi.pm10}` : 'No AQI data';
  const nCtx = news.slice(0, 20).map((n, i) => `${i + 1}. ${n.title} [${n.source}]`).join('\n');

  const prompt = `You are an intelligence analyst for the Government of Telangana, India. You serve senior IAS/IPS officers and the Chief Minister. Analyze the following real-time data and produce a structured intelligence briefing.

- Every claim in your analysis must trace back to a specific headline number or data point provided below.
- BE CONSERVATIVE: Do not imagine connections (like weather impacting an event) unless the connection is obvious and high-impact.
- NO HALLUCINATIONS: Do not misattribute content. If headline #15 is about a fire, do not say #15 is about weather.
- IGNORE metadata/LPG prices/generic items for the executive summary. Focus on Governance, Security, and Public Safety.

CURRENT DATE/TIME: ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}

WEATHER & ENVIRONMENT:
${wCtx}
${aCtx}

LATEST NEWS HEADLINES (Past 24 Hours Only):
${nCtx || 'No news available'}

GOLD SPOT ESTIMATE: ${gold ? '~₹'+gold+'/gram (not a retail quote)' : 'Unavailable'}

Produce the following sections in clean HTML (use <h3>, <p>, <ul>, <li> tags only, no markdown):

1. <h3>📋 Executive Summary</h3> — 3-4 concise lines covering the most critical developments for the CM/DGP. ONLY mention events from the headlines above. Be specific with names, places, numbers.

2. <h3>🚨 Risk Assessment</h3> — List top 3-5 risks with severity (HIGH/MEDIUM/LOW). Use <span class="risk-high">, <span class="risk-medium">, or <span class="risk-low"> for severity tags. Base risks ONLY on the data provided.

3. <h3>🔗 Cross-Correlation</h3> — Identify 2-3 connections between different news items or data points.

4. <h3>💡 Recommendations</h3> — 3-5 actionable items for immediate attention by senior administration.

5. <h3>🗺️ District Focus</h3> — Highlight which districts need immediate attention and why.

Keep the tone formal, concise, and actionable. This is for decision-makers, not the public. DO NOT invent or assume any events not present in the headlines.`;

  const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    signal: AbortSignal.timeout(attempt===1 ? 90000 : 45000),
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + API_KEY,
      'HTTP-Referer': 'https://github.com/subbu0111/telanganamonitor',
      'X-Title': 'TelanganaMonitor'
    },
    body: JSON.stringify({
      model: process.env.OPENROUTER_MODEL || 'openrouter/free',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.3,
      max_tokens: 4096,
      reasoning: {effort: "low", exclude: true}
    })
  });

  const data = await response.json();
  if (data.error) { log('Provider HTTP '+response.status); throw new Error('API error'); }
  const choice = data.choices?.[0];
  const content = choice?.message?.content;
  if (typeof content==='string' && content.trim()) return content;
  if (Array.isArray(content)) return content.filter(p=>p.type==='text').map(p=>p.text).join(' ');
  log('No report text returned. Finish reason '+String(choice?.finish_reason).slice(0,30));
  return '';
}

function extractExecutiveSummary(html) {
  if (!html) return '';
  const m = html.match(/Executive Summary<\/h3>([\s\S]*?)(?=<h3>|$)/i);
  return m ? m[1].trim() : html.substring(0, 500);
}

// ── Main ───────────────────────────────────────

function clean(html) {
  return html.replace(/\x60{3}(?:html)?/gi,'').replace(/<(?!\/?(?:h3|p|ul|li|strong|br)>)/gi,'&lt;');
}

const {slotFor}=require('./snapshot-schedule');
function windowKey(ms){
  return slotFor(ms)?.key || '';
}
function fetch(url, options={}) {
  return globalThis.fetch(url, {signal:AbortSignal.timeout(12000), ...options});
}
async function main() {
  const slot = windowKey(Date.now());
  if(!slot){log('Outside today’s scheduled windows (IST). No snapshot recorded.');return;}
  let summaries = JSON.parse(fs.readFileSync(SUMMARIES_FILE,'utf8'));
  if (!Array.isArray(summaries)) throw Error('Invalid snapshot archive');
  const existing = summaries.find(s=>windowKey(Date.parse(s.timestamp))===slot);
  if (existing && !existing.fallback) {
    log('Already captured AI snapshot for '+slot+' IST. Skipping.');
    return;
  }
  log('🔄 GitHub Actions: Starting AI analysis...');



  const [weather, aqi, news, gold] = await Promise.all([
    fetchWeather(), fetchAQI(), fetchNews(), fetchGold()
  ]);

  log(`📊 Data: Weather ${weather ? '✅' : '❌'}, AQI ${aqi ? '✅' : '❌'}, News ${news.length}, Gold ${gold ? '✅' : '❌'}`);

  const cached = readJSON(path.join(DATA_DIR,'telangana-news.json'));
  if (cached.articles?.length && Date.now()-Date.parse(cached.updatedAt)<86400000) {
    const seen = new Set(news.map(n=>n.title));
    for (const item of cached.articles) {
      if (news.length>=20) break;
      if (!seen.has(item.title)) {news.push(item); seen.add(item.title);}
    }
  }
  let fullAnalysis;
  for (let attempt=1; API_KEY && news.length && attempt<=2; attempt++) {
    try {
      const result = clean(await runAIAnalysis(weather,aqi,news,gold,attempt));
      if (result.replace(/<[^>]+>/g,'').trim().length>=40) {
        fullAnalysis=result;
        break;
      }
    } catch (error) { log('AI attempt '+attempt+' failed ('+error.name+' '+(error.cause?.code||'')+')'); }
    if (attempt===1) await new Promise(resolve=>setTimeout(resolve,5000));
  }
  const fallback = !fullAnalysis?.trim();
  if (fallback) {
    console.warn('::warning::AI unavailable. Keeping a source-only snapshot.');
    if (existing) return;
    if (!news.length && !weather && !aqi && !gold) throw Error('No current data');
    const rows = news.slice(0,10).map(n=>'<li>'+String(n.title).replaceAll('&','&amp;').replaceAll('<','&lt;')+'</li>');
    fullAnalysis='<h3>Headline snapshot · AI unavailable</h3>'+(rows.length?'<ul>'+rows.join('')+'</ul>':'<p>Only sensor or market data available.</p>');
  }
  const execSummary = fallback ? fullAnalysis : extractExecutiveSummary(fullAnalysis);
  const now = new Date();

  if (windowKey(now.getTime())!==slot) throw Error('Window changed. Recollecting.');
  const entry = {
    slot,
    recovered: !fallback && (Boolean(existing) || process.env.RECOVERY==='true'),
    fallback,
    timestamp: now.toISOString(),
    timestampIST: now.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
    executiveSummary: execSummary,
    fullAnalysis: fullAnalysis,
    dataSnapshot: {
      temperature: weather ? weather.temperature_2m + '°C' : 'N/A',
      humidity: weather ? weather.relative_humidity_2m + '%' : 'N/A',
      wind: weather ? weather.wind_speed_10m + ' km/h' : 'N/A',
      weatherDesc: weather ? (WMO[weather.weather_code] || 'Unknown') : 'N/A',
      aqi: aqi ? aqi.european_aqi : 'N/A',
      pm25: aqi ? aqi.pm2_5 : 'N/A',
      goldPerGram: gold ? '~₹' + gold.toLocaleString('en-IN') : 'N/A',
      goldSource: gold ? 'USD spot converted with recent INR FX' : '',
      newsCount: news.length,
      topHeadlines: news.slice(0, 5).map(n => n.title)
    }
  };

  if (existing) summaries = summaries.filter(s=>s!==existing);
  summaries.push(entry);

  // Keep last 30 days
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  summaries = summaries.filter(s => new Date(s.timestamp) >= cutoff);

  writeJSON(SUMMARIES_FILE, summaries);

  log(`✅ Saved! Total: ${summaries.length} entries`);
  log(`📋 Summary: ${execSummary.replace(/<[^>]*>/g, '').substring(0, 200)}...`);
}

main().catch(e => { console.error('Fatal:', e); process.exit(1); });
