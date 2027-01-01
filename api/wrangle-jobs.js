// Frontier: live jobs from the Wrangle API (https://docs.wranglejobs.com/api-return-jobs).
// Runs one Wrangle "Search for Jobs" call per Frontier segment, turns the results into the same
// shape as the site's own jobs data, and caches the answer at Vercel's edge for an hour.
//
// Env vars (Vercel > Project > Settings > Environment Variables):
//   WRANGLE_API_KEY   required. Your Wrangle API key (from support@wranglejobs.com). Never exposed to the browser.
//   WRANGLE_SEARCHES  optional. JSON object of segment id -> search text, to change what each segment pulls, e.g.
//                     {"aerospace":"aerospace engineer","energy":"fusion OR solar","robotics":"robotics"}
//   WRANGLE_FILTERS   optional. JSON array of the three Wrangle filters (level, salary, location).
//                     Default: ["All Levels","All Salaries","USA Only"]
//   WRANGLE_LIMIT     optional. Most jobs kept per segment. Default 60.
//
// GET /api/wrangle-jobs            -> { source, count, jobs: [...] }
// GET /api/wrangle-jobs?segment=energy

const ENDPOINT = 'https://app.wranglejobs.com/api/api-return-jobs';
const SEGMENTS = {
  aerospace: { name: 'Aerospace', search: 'aerospace' },
  tech: { name: 'Tech startups', search: 'AI startup' },
  energy: { name: 'Energy', search: 'energy' },
  infrastructure: { name: 'Infrastructure', search: 'infrastructure' },
  robotics: { name: 'Robotics', search: 'robotics' },
  biotech: { name: 'Biotech', search: 'biotech' }
};
const SORTINGS = ['Recency', 'Relevance', 'Salary'];
const NYC_RE = /(new york|nyc|manhattan|brooklyn|queens|bronx|jersey city|hoboken)/i;

const slug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const clean = s => String(s || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').replace(/ ([.,;:!?])/g, '$1').trim();
const isoDay = secs => {
  const n = Number(secs);
  if (!n) return null;
  const d = new Date((n < 1e12 ? n * 1000 : n));
  return isNaN(d) ? null : d.toISOString().slice(0, 10);
};
function json(env, fallback) {
  try { return env ? JSON.parse(env) : fallback; } catch (e) { return fallback; }
}

// Wrangle job -> Frontier job (same fields the jobs page and job profile page read)
function toFrontier(w, segId) {
  const seg = SEGMENTS[segId];
  const locs = Array.isArray(w.locationRestrictions) ? w.locationRestrictions.filter(Boolean) : [];
  const location = locs.join(' / ');
  const remote = locs.some(l => /remote/i.test(l));
  const max = Number(w.maxSalary) || 0;
  const company = clean(w.companyName) || 'Company';
  const title = clean(w.title) || 'Role';
  const about = clean(w.description) || clean(w.excerpt);
  return {
    id: 'wrangle-' + slug(w.id || w.guid || company + '-' + title),
    source: 'Wrangle',
    title,
    company,
    company_slug: slug(company),
    segment: segId,
    segment_name: seg.name,
    segments: [segId],
    location,
    location_filter_group: remote ? 'Remote' : (locs[0] || null),
    office_type: remote ? 'Remote' : null,
    nyc: NYC_RE.test(location),
    pay_posted: max > 0,
    pay_text: max > 0 ? 'Up to $' + Math.round(max / 1000) + 'K' : null,
    pay_max_k_usd: max > 0 ? Math.round(max / 1000) : null,
    pay_note: null,
    posted_on: isoDay(w.pubDate),
    expires_on: isoDay(w.expiryDate),
    stars: 0,
    dream_job: false,
    score: 0,
    seniority: Array.isArray(w.seniority) ? w.seniority : [],
    categories: Array.isArray(w.categories) ? w.categories : [],
    collections: [{ id: 'wrangle', name: 'Live from Wrangle' }],
    logo_url: /^https?:\/\//.test(w.companyLogo || '') ? w.companyLogo : null,
    logo_fallback_initial: company[0].toUpperCase(),
    apply_url: w.applyNowLink || w.guid || null,
    profile: {
      the_role: about ? [about] : [],
      what_youll_do: [],
      what_youll_bring: [],
      eligibility: locs.length ? 'Open to candidates in: ' + locs.join(', ') + '.' : null,
      why_we_picked_it: null
    }
  };
}

async function searchSegment(segId, search, key, filters, sorting) {
  const r = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify({ sorting, filters, search })
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error('Wrangle ' + r.status + ' for "' + search + '": ' + t.slice(0, 200));
  }
  const d = await r.json();
  // the docs show the list under "profiles" for search and "jobs" for recommendations; accept either, or a bare array
  const list = Array.isArray(d) ? d : (d && (d.jobs || d.profiles || d.results)) || [];
  return list.map(w => toFrontier(w, segId));
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const key = process.env.WRANGLE_API_KEY;
  if (!key) return res.status(503).json({ error: 'not_configured', detail: 'Set WRANGLE_API_KEY in Vercel.', jobs: [] });

  const overrides = json(process.env.WRANGLE_SEARCHES, {});
  const filters = json(process.env.WRANGLE_FILTERS, ['All Levels', 'All Salaries', 'USA Only']);
  const limit = Math.max(1, Math.min(parseInt(process.env.WRANGLE_LIMIT || '60', 10) || 60, 200));
  const q = req.query || {};
  const sorting = SORTINGS.includes(q.sort) ? q.sort : 'Recency';
  const only = q.segment && SEGMENTS[q.segment] ? [q.segment] : Object.keys(SEGMENTS);

  const results = await Promise.allSettled(only.map(id =>
    searchSegment(id, overrides[id] || SEGMENTS[id].search, key, filters, sorting).then(list => list.slice(0, limit))));
  const errors = results.filter(r => r.status === 'rejected').map(r => String(r.reason).slice(0, 300));
  if (errors.length === results.length) {
    console.error('wrangle-jobs: all searches failed', errors);
    return res.status(502).json({ error: 'upstream_error', detail: errors[0], jobs: [] });
  }
  if (errors.length) console.error('wrangle-jobs: some searches failed', errors);

  // one row per job; a job found under two segments keeps both
  const byId = new Map();
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    for (const j of r.value) {
      const seen = byId.get(j.id);
      if (seen) { if (!seen.segments.includes(j.segment)) seen.segments.push(j.segment); }
      else byId.set(j.id, j);
    }
  }
  const today = new Date().toISOString().slice(0, 10);
  const jobs = [...byId.values()].filter(j => !j.expires_on || j.expires_on >= today);

  res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=86400');
  return res.status(200).json({ source: 'wrangle', count: jobs.length, partial: errors.length > 0, jobs });
};

module.exports.toFrontier = toFrontier;
