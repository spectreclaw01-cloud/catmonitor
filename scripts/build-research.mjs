#!/usr/bin/env node
/** Build the self-contained evidence page. No dependencies or remote assets. */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const inputPath = path.resolve(process.argv[2] || path.join(root, 'docs/research/evidence.json'));
const outputPath = path.resolve(process.argv[3] || path.join(root, 'research.html'));
const evidence = JSON.parse(await readFile(inputPath, 'utf8'));
if (!Array.isArray(evidence.papers) || evidence.papers.length === 0) {
  throw new Error('The evidence file must contain a non-empty papers array.');
}
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const plain = value => Array.isArray(value) ? value.join('; ') : String(value ?? '');
const safeUrl = value => {
  try {
    const url = new URL(String(value));
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
};
const original = p => p.isPrimary === true || (p.isPrimary === undefined && p.isPrimaryResearch === true);
const sectionReviewed = p => p.accessLevel === 'full_text';
const anchorIds = new Set();
const anchorFor = (value, fallback) => {
  const base = String(value || fallback).replace(/[^a-zA-Z0-9_.:-]/g, '-');
  let result = base || fallback;
  let suffix = 1;
  while (anchorIds.has(result)) result = base + '-' + suffix++;
  anchorIds.add(result);
  return result;
};
const papers = evidence.papers.map((p, index) => ({ ...p, anchor: anchorFor(p.id, 'paper-' + (index + 1)) }));
const byPmid = new Map(papers.filter(p => p.pmid).map(p => [String(p.pmid), p.anchor]));
const counts = {
  total: papers.length,
  primary: papers.filter(original).length,
  fullText: papers.filter(sectionReviewed).length,
  abstract: papers.filter(p => !sectionReviewed(p)).length,
};
counts.reviewOrGuideline = counts.total - counts.primary;
if (evidence.counts?.total !== undefined && Number(evidence.counts.total) !== counts.total) {
  throw new Error('The supplied total does not match the number of paper records.');
}
const unique = values => [...new Set(values.filter(Boolean).map(String))].sort((a, b) => a.localeCompare(b));
const topics = unique(papers.flatMap(p => Array.isArray(p.topics) ? p.topics : []));
const tracks = unique(papers.map(p => p.track));
const years = unique(papers.map(p => p.year)).sort((a, b) => Number(b) - Number(a));
const date = /^\d{4}-\d{2}-\d{2}$/.test(evidence.reviewDate || '')
  ? new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }).format(new Date(evidence.reviewDate + 'T12:00:00Z'))
  : plain(evidence.reviewDate);
const option = value => '<option value="' + esc(value) + '">' + esc(value) + '</option>';
const icon = (name, extra = '') => {
  const paths = {
    book: '<path d="M12 6v15m0-15C9 3 5 3 2 4v15c3-1 7-1 10 2 3-3 7-3 10-2V4c-3-1-7-1-10 2Z"/>',
    back: '<path d="m14 6-6 6 6 6"/>',
    arrow: '<path d="M7 17 17 7M7 7h10v10"/>',
    search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
    chevron: '<path d="m6 9 6 6 6-6"/>',
    moon: '<path d="M20.7 13.1A9 9 0 0 1 10.9 3.3a9 9 0 1 0 9.8 9.8Z"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-10v.1"/>',
  };
  return '<svg ' + extra + ' aria-hidden="true" viewBox="0 0 24 24">' + paths[name] + '</svg>';
};
const sourceLink = (url, label) => {
  const valid = safeUrl(url);
  return valid ? '<a class="source-link" href="' + esc(valid) + '" target="_blank" rel="noopener noreferrer">' + esc(label) + icon('arrow') + '<span class="sr-only"> (opens a new tab)</span></a>' : '';
};
const annotation = (title, body, className = '') => '<div class="annotation ' + className + '"><h4>' + esc(title) + '</h4><p>' + esc(plain(body) || 'Not reported in the reviewed material.') + '</p></div>';
const renderPaper = p => {
  const primary = original(p);
  const full = sectionReviewed(p);
  const aliases = (Array.isArray(p.aliases) ? p.aliases : []).filter(a => typeof a === 'string' && a !== p.id && !anchorIds.has(a)).map(a => '<span id="' + esc(anchorFor(a, 'alias')) + '" class="anchor-alias"></span>').join('');
  const normalizedTopics = Array.isArray(p.topics) ? p.topics.map(String) : [];
  const search = [p.title, p.authors, p.journal, p.year, p.track, p.studyType, p.pmid, p.doi, p.id, ...normalizedTopics].join(' ').toLowerCase();
  const population = [p.species, p.population].filter(Boolean).map(plain).join(' · ');
  const links = [sourceLink(p.url, 'Original source')];
  if (p.doi) links.push(sourceLink('https://doi.org/' + encodeURIComponent(p.doi), 'DOI'));
  if (/^\d+$/.test(String(p.pmid || '')) && !String(p.url).includes('pubmed.ncbi.nlm.nih.gov')) links.push(sourceLink('https://pubmed.ncbi.nlm.nih.gov/' + p.pmid + '/', 'PubMed'));
  if (p.fullTextUrl && safeUrl(p.fullTextUrl) !== safeUrl(p.url)) links.push(sourceLink(p.fullTextUrl, 'Full-text source'));
  const funding = p.fundingConflict || p.funding || p.conflicts || 'Not assessed.';
  return `<details class="paper" id="${esc(p.anchor)}" data-search="${esc(search)}" data-topic="${esc(JSON.stringify(normalizedTopics))}" data-track="${esc(p.track)}" data-year="${esc(p.year)}" data-primary="${primary}" data-access="${full ? 'full_text' : 'abstract'}" data-title="${esc(p.title)}">
    ${aliases}
    <summary>
      <div class="paper-heading"><div class="paper-overline"><span>${esc(p.id)}</span><span>${esc(p.year)}</span><span>${esc(p.track)}</span></div><h3>${esc(p.title)}</h3><p class="citation">${esc(p.authors)} <span>·</span> ${esc(p.journal)}</p><div class="paper-badges"><span class="badge ${primary ? 'original' : 'review'}">${primary ? 'Original research' : 'Review / guideline'}</span><span class="badge ${full ? 'full' : ''}">${full ? 'Relevant full-text sections reviewed' : 'Abstract reviewed'}</span></div></div>
      <span class="disclosure">${icon('chevron')}<span class="sr-only">Read evidence annotation</span></span>
    </summary>
    <div class="paper-body">
      <div class="study-grid"><div><span class="field-label">Study design</span><p>${esc(p.studyType)}</p></div><div><span class="field-label">Sample</span><p>${esc(plain(p.sampleSize) || 'Not reported in the material reviewed')}</p></div><div class="wide"><span class="field-label">Population</span><p>${esc(population)}</p></div><div class="wide"><span class="field-label">Intervention or exposure</span><p>${esc(plain(p.interventionOrExposure) || 'See the original source.')}</p></div></div>
      ${annotation('What it found', p.keyFinding)}
      ${annotation('What limits the conclusion', p.limitations, 'caution')}
      ${annotation('What it means for CatMonitor', p.catmonitorImplication, 'application')}
      <div class="topic-chips">${normalizedTopics.map(t => '<span>' + esc(t) + '</span>').join('')}</div>
      <div class="source-row">${links.join('')}<a class="permalink" href="#${esc(p.anchor)}">Link to this paper</a></div>
      <details class="review-notes"><summary>Review notes &amp; disclosures</summary><div>${annotation('Funding & conflicts', funding)}${annotation('Verification', p.verificationNotes)}<p class="appraisal">Qualitative appraisal: <strong>${esc(p.evidenceStrength || 'not assigned')}</strong>. This is not a formal GRADE rating.</p><p class="identifiers">${p.pmid ? 'PMID ' + esc(p.pmid) : ''}${p.pmid && p.doi ? ' · ' : ''}${p.doi ? 'DOI ' + esc(p.doi) : ''}</p></div></details>
    </div>
  </details>`;
};
const renderHighlight = (h, index) => {
  const refs = (h.pmids || []).map(String).filter(pmid => byPmid.has(pmid));
  return '<article class="highlight"><span class="highlight-number">' + String(index + 1).padStart(2, '0') + '</span><h3>' + esc(h.title) + '</h3><p>' + esc(h.body) + '</p><div class="highlight-sources">' + refs.map((pmid, i) => '<a href="#' + esc(byPmid.get(pmid)) + '">Paper ' + (i + 1) + icon('arrow') + '<span class="sr-only">, PMID ' + esc(pmid) + '</span></a>').join('') + '</div></article>';
};

const style = String.raw`
:root{color-scheme:dark;--bg:#000;--surface:#1c1c1e;--raised:#262628;--input:#2c2c2e;--ink:#f5f5f7;--muted:#a9a9b2;--line:#38383d;--accent:#78b6ff;--accent-bg:#162a42;--mint:#85d4bb;--mint-bg:#14322b;--amber:#e7be80;--amber-bg:#33291a;--glass:#08080adf;--shadow:0 12px 40px #00000020}
:root[data-theme="light"]{color-scheme:light;--bg:#f2f2f7;--surface:#fff;--raised:#f6f6f9;--input:#f2f2f7;--ink:#1c1c1e;--muted:#62626b;--line:#dedee5;--accent:#005ecb;--accent-bg:#e8f2ff;--mint:#11634b;--mint-bg:#e4f4ed;--amber:#82520c;--amber-bg:#fff2dc;--glass:#f2f2f7e8;--shadow:0 12px 40px #23233306}
*{box-sizing:border-box}html{scroll-padding-top:22px}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.65 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",sans-serif;-webkit-font-smoothing:antialiased;letter-spacing:-.15px}h1,h2,h3,h4,p{margin:0}button,input,select{font:inherit}a{color:var(--accent);text-underline-offset:4px}button,a,summary{-webkit-tap-highlight-color:transparent}button{cursor:pointer;touch-action:manipulation}a,button,input,select,summary{outline-offset:5px}a:focus-visible,button:focus-visible,input:focus-visible,select:focus-visible,summary:focus-visible{outline:3px solid var(--accent)}button,input,select{color:var(--ink)}button{border:0}svg{height:20px;width:20px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;flex-shrink:0}[hidden]{display:none!important}.wrap{max-width:1140px;padding:27px 34px 70px;margin:auto}.topbar{display:flex;justify-content:space-between;align-items:center;gap:20px;margin-bottom:59px}.brand{display:flex;gap:11px;align-items:center;font-weight:700;color:var(--ink);text-decoration:none}.brand-mark{width:39px;height:39px;border:1px solid #ffffff20;border-radius:13px;display:grid;place-items:center;background:linear-gradient(150deg,#2798ff,#0755bd);color:#fff;box-shadow:inset 0 1px 1px #ffffff30}.topbar-right{display:flex;align-items:center;gap:20px}.back-link{display:inline-flex;gap:3px;align-items:center;min-height:44px;font-size:13px;text-decoration:none;font-weight:600}.back-link svg{width:16px;height:16px}.theme-switch{display:flex;border:1px solid var(--line);background:var(--surface);padding:4px;gap:2px;border-radius:14px}.theme-switch button{display:flex;align-items:center;justify-content:center;gap:6px;min-height:36px;padding:6px 11px;background:transparent;color:var(--muted);border-radius:10px;font-size:12px;font-weight:650}.theme-switch svg{width:15px;height:15px}.theme-switch button[aria-pressed="true"]{background:var(--input);color:var(--ink);box-shadow:0 2px 6px #00000015}.hero{max-width:790px}.eyebrow{text-transform:uppercase;letter-spacing:1.6px;font-size:11px;font-weight:700;color:var(--accent);margin-bottom:12px}h1{font-size:clamp(39px,5.4vw,62px);line-height:1.08;letter-spacing:-2.2px;font-weight:750}.hero-copy{margin-top:18px;font-size:17px;color:var(--muted);line-height:1.65;max-width:650px}.review-date{display:flex;gap:9px;flex-wrap:wrap;color:var(--muted);font-size:12px;margin-top:19px}.review-date a{font-weight:600}.stats{display:grid;grid-template-columns:1.15fr 1fr 1fr 1fr;gap:13px;margin:31px 0 17px}.stat{background:var(--surface);border:1px solid var(--line);border-radius:23px;padding:20px 22px}.stat dt{font-size:11px;color:var(--muted);line-height:1.5}.stat dd{font-size:36px;font-weight:700;line-height:1.15;letter-spacing:-1.3px;margin:8px 0}.stat small{display:block;color:var(--muted);font-size:10px;line-height:1.5}.stat:first-child dd{color:var(--accent)}.trust-note{display:flex;gap:11px;align-items:flex-start;color:var(--muted);font-size:12px;padding:17px 19px;border-radius:17px;border:1px solid var(--line);background:var(--surface)}.trust-note svg{color:var(--amber);margin-top:1px;width:18px;height:18px}.trust-note strong{font-weight:650;color:var(--ink)}.section{margin-top:40px}.section-head{display:flex;justify-content:space-between;gap:18px;align-items:baseline;margin:0 2px 16px}h2{font-size:23px;font-weight:720;letter-spacing:-.75px}.section-head p{color:var(--muted);font-size:12px}.highlights{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:13px}.highlight{border:1px solid var(--line);background:var(--surface);border-radius:23px;padding:23px;display:flex;flex-direction:column;align-items:flex-start}.highlight-number{color:var(--accent);background:var(--accent-bg);border-radius:10px;padding:4px 8px;font-size:11px;font-weight:700;margin-bottom:17px;font-variant-numeric:tabular-nums}.highlight h3{font-size:16px;line-height:1.45;letter-spacing:-.3px}.highlight p{font-size:12px;color:var(--muted);margin:10px 0 17px}.highlight-sources{display:flex;flex-wrap:wrap;gap:7px;margin-top:auto}.highlight-sources a{font-size:10px;display:flex;align-items:center;gap:2px;min-height:28px;padding:2px 5px;text-decoration:none}.highlight-sources svg{width:12px;height:12px}.methodology{padding:21px 24px;background:var(--surface);border:1px solid var(--line);border-radius:22px;margin-top:17px}.methodology summary{cursor:pointer;font-size:14px;font-weight:650;min-height:28px}.methodology-body{padding-top:14px;font-size:12px;color:var(--muted)}.methodology-body p+p{margin-top:12px}.methodology-body h3{font-size:12px;color:var(--ink);margin:17px 0 5px}.track-counts{display:grid;grid-template-columns:1fr 1fr;gap:8px 24px;margin:17px 0}.track-counts div{display:flex;justify-content:space-between;gap:20px;border-bottom:1px solid var(--line);padding:7px 0}.track-counts dt{font-size:11px;color:var(--muted)}.track-counts dd{font-size:12px;font-weight:700;margin:0}.filter-panel{background:var(--surface);border:1px solid var(--line);padding:21px;border-radius:23px;margin-bottom:16px}.search-label{display:block}.search-box{display:block;position:relative}.search-box svg{position:absolute;left:14px;top:50%;transform:translateY(-50%);color:var(--muted);width:20px;height:20px}.search-box input{width:100%;border:1px solid var(--line);border-radius:13px;min-height:49px;padding:11px 15px 11px 43px;background:var(--input);font-size:16px;line-height:1.5}.search-box input::placeholder{color:var(--muted);opacity:1}.filter-grid{display:grid;grid-template-columns:1.25fr 1.2fr .65fr 1.1fr 1.1fr;gap:12px;margin-top:15px}.filter-grid label{min-width:0}.filter-grid label>span{display:block;color:var(--muted);font-size:11px;font-weight:550;margin:0 0 6px 2px}.filter-grid select{width:100%;max-width:100%;border:1px solid var(--line);border-radius:11px;min-height:44px;padding:9px 29px 9px 10px;background:var(--input);font-size:12px;text-overflow:ellipsis}.filter-footer{display:flex;justify-content:space-between;align-items:center;gap:15px;margin-top:12px}.filter-help{color:var(--muted);font-size:11px}.clear-button{display:inline-flex;min-height:38px;align-items:center;justify-content:center;padding:6px 12px;border-radius:10px;background:var(--accent-bg);color:var(--accent);font-size:12px;font-weight:600;white-space:nowrap}.results-toolbar{display:flex;justify-content:space-between;align-items:center;gap:16px;padding:0 3px;margin:0 0 13px;min-height:37px}.results-count{color:var(--muted);font-size:12px}.results-count strong{color:var(--ink)}.results-actions{display:flex;align-items:center;gap:10px}.results-actions button{background:transparent;color:var(--accent);font-size:11px;min-height:37px;padding:4px 7px}.results-actions select{font-size:11px;min-height:37px;border:1px solid var(--line);border-radius:10px;background:var(--surface);padding:5px 8px}.paper-list{display:grid;gap:12px}.paper{background:var(--surface);border:1px solid var(--line);border-radius:21px;box-shadow:var(--shadow);scroll-margin-top:22px;overflow:hidden;position:relative}.paper>summary{list-style:none;cursor:pointer;display:flex;gap:20px;align-items:flex-start;padding:22px 24px}.paper>summary::-webkit-details-marker{display:none}.paper>summary::marker{display:none;content:""}.paper-heading{min-width:0;flex:1}.paper-overline{display:flex;flex-wrap:wrap;gap:6px 9px;color:var(--muted);font-size:10px;font-weight:550;line-height:1.5;margin-bottom:9px}.paper-overline span+span:before{content:"·";padding-right:9px;color:var(--muted)}.paper-overline span:first-child{color:var(--accent);font-variant-numeric:tabular-nums}.paper h3{font-size:17px;font-weight:650;letter-spacing:-.35px;line-height:1.5;max-width:930px;overflow-wrap:anywhere}.citation{font-size:11px;color:var(--muted);margin:9px 0 0;line-height:1.7;overflow-wrap:anywhere}.citation span{margin:0 5px}.paper-badges{display:flex;gap:6px;flex-wrap:wrap;margin-top:12px}.badge{font-size:10px;line-height:1.45;border-radius:7px;padding:5px 7px;background:var(--input);color:var(--muted)}.badge.original{background:var(--accent-bg);color:var(--accent)}.badge.review{background:var(--amber-bg);color:var(--amber)}.badge.full{background:var(--mint-bg);color:var(--mint)}.disclosure{display:grid;place-items:center;border-radius:50%;width:30px;height:30px;flex-shrink:0;margin-top:1px;background:var(--raised);color:var(--muted)}.disclosure svg{width:16px;height:16px;transition:transform .18s}.paper[open]>summary .disclosure svg{transform:rotate(180deg)}.paper[open]>summary{border-bottom:1px solid var(--line)}.paper-body{padding:23px 24px 22px}.study-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px 24px;padding:17px 19px;background:var(--raised);border-radius:14px;margin-bottom:21px}.study-grid .wide{grid-column:1/-1}.field-label{font-size:10px;display:block;color:var(--muted);font-weight:600;margin-bottom:4px}.study-grid p{font-size:12px;overflow-wrap:anywhere}.annotation{margin:16px 0}.annotation h4{font-size:12px;font-weight:650;margin-bottom:6px}.annotation p{font-size:13px;line-height:1.8;color:var(--muted);overflow-wrap:anywhere;white-space:pre-line}.annotation.caution h4{color:var(--amber)}.annotation.application{background:var(--accent-bg);padding:15px 17px;border-radius:13px;margin-top:20px}.annotation.application h4{color:var(--accent)}.annotation.application p{color:var(--ink)}.topic-chips{display:flex;gap:6px;flex-wrap:wrap;margin:20px 0 15px}.topic-chips span{padding:4px 7px;border-radius:7px;background:var(--raised);color:var(--muted);font-size:10px}.source-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.source-link{display:inline-flex;align-items:center;justify-content:center;gap:5px;font-size:11px;min-height:36px;padding:5px 10px;background:var(--raised);border-radius:10px;text-decoration:none;font-weight:550}.source-link svg{width:13px;height:13px}.permalink{font-size:11px;margin-left:auto;min-height:36px;display:flex;align-items:center}.review-notes{margin-top:19px;border-top:1px solid var(--line);padding-top:13px}.review-notes>summary{font-size:11px;color:var(--muted);cursor:pointer;min-height:30px;padding-top:5px}.review-notes .annotation{margin:10px 0}.review-notes .annotation h4{font-size:11px}.review-notes .annotation p,.appraisal,.identifiers{font-size:11px;color:var(--muted);line-height:1.7}.identifiers{margin-top:9px;overflow-wrap:anywhere}.anchor-alias{position:absolute;top:0}.empty-state{background:var(--surface);padding:35px 22px;border:1px dashed var(--line);border-radius:21px;text-align:center}.empty-state h3{font-size:18px}.empty-state p{margin:8px 0 18px;color:var(--muted);font-size:13px}.page-foot{border-top:1px solid var(--line);display:flex;justify-content:space-between;align-items:flex-start;gap:25px;margin-top:36px;padding:23px 3px;color:var(--muted);font-size:11px}.page-foot p{max-width:660px}.foot-links{display:flex;gap:14px;flex-wrap:wrap;justify-content:flex-end;flex-shrink:0}.foot-links a{min-height:30px}.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}.no-script{background:var(--amber-bg);color:var(--amber);padding:14px 18px;border-radius:14px;font-size:12px;margin-bottom:20px}.skip-link{position:fixed;top:10px;left:10px;z-index:10;background:var(--surface);padding:10px 15px;border:2px solid var(--accent);border-radius:10px;transform:translateY(-150%)}.skip-link:focus{transform:translateY(0)}
@media(min-width:800px){.highlight:nth-child(4),.highlight:nth-child(5){grid-column:span 1}.highlights:has(.highlight:nth-child(5):last-child){grid-template-columns:repeat(6,minmax(0,1fr))}.highlights:has(.highlight:nth-child(5):last-child) .highlight{grid-column:span 2}.highlights:has(.highlight:nth-child(5):last-child) .highlight:nth-child(4),.highlights:has(.highlight:nth-child(5):last-child) .highlight:nth-child(5){grid-column:span 3}}
@media(max-width:920px){.filter-grid{grid-template-columns:1.2fr 1.2fr .7fr}.filter-grid label:nth-child(4),.filter-grid label:nth-child(5){grid-column:span 1}.stats{gap:10px}.stat{padding:18px}.highlights{grid-template-columns:repeat(2,minmax(0,1fr))}.page-foot{flex-direction:column;gap:14px}.foot-links{justify-content:flex-start}}
@media(max-width:600px){.wrap{padding:20px 18px max(35px,env(safe-area-inset-bottom))}.topbar{margin-bottom:36px;gap:12px;flex-wrap:wrap}.brand{gap:8px;font-size:14px}.brand-mark{width:33px;height:33px;border-radius:11px}.brand-mark svg{height:18px;width:18px}.topbar-right{gap:10px;margin-left:auto}.back-link{font-size:11px;min-height:40px}.theme-switch{padding:3px;border-radius:11px}.theme-switch button{padding:5px 8px;min-height:34px;font-size:10px;gap:4px}.theme-switch svg{height:13px;width:13px}.eyebrow{font-size:10px;margin-bottom:11px;letter-spacing:1.4px}h1{font-size:42px;letter-spacing:-1.8px}.hero-copy{font-size:15px;margin-top:15px;line-height:1.7}.review-date{font-size:11px;margin-top:16px}.stats{grid-template-columns:1fr 1fr;margin-top:25px;gap:10px}.stat{padding:17px 18px;border-radius:19px}.stat dd{font-size:34px;margin:7px 0}.stat dt{font-size:11px}.stat small{font-size:10px}.trust-note{padding:15px;font-size:11px;line-height:1.7;gap:9px;border-radius:15px}.section{margin-top:31px}.section-head{align-items:flex-start;flex-direction:column;gap:3px;margin-bottom:13px}h2{font-size:22px}.section-head p{font-size:11px}.highlights{grid-template-columns:1fr;gap:10px}.highlight{padding:20px;border-radius:20px}.highlight-number{margin-bottom:12px}.highlight h3{font-size:16px}.highlight p{font-size:12px;margin:9px 0 12px}.highlight-sources a{font-size:11px;min-height:32px}.methodology{padding:18px 20px;border-radius:20px}.methodology-body{font-size:12px}.track-counts{grid-template-columns:1fr;gap:0}.filter-panel{padding:16px;border-radius:20px}.filter-grid{grid-template-columns:1fr 1fr;gap:12px 10px;margin-top:14px}.filter-grid label:first-child{grid-column:1/-1}.filter-grid select{font-size:16px;min-height:46px;padding-left:10px}.filter-grid label>span{font-size:10px}.search-box input{font-size:16px;min-height:48px}.search-box input::placeholder{font-size:13px}.filter-footer{align-items:center;gap:10px}.filter-help{font-size:10px}.clear-button{font-size:11px;min-height:40px;padding:6px 10px}.results-toolbar{align-items:flex-start;gap:8px;flex-wrap:wrap}.results-count{font-size:11px;line-height:1.5;padding:8px 0}.results-actions{gap:5px;margin-left:auto}.results-actions button{font-size:10px}.results-actions select{font-size:11px;max-width:135px}.paper{border-radius:19px}.paper>summary{padding:19px 18px;gap:11px}.paper h3{font-size:15px;line-height:1.55;letter-spacing:-.2px}.paper-overline{font-size:9px;margin-bottom:8px;gap:5px 6px}.paper-overline span+span:before{padding-right:6px}.paper-overline span:last-child{flex-basis:100%}.paper-overline span:last-child:before{content:none}.citation{font-size:10px;line-height:1.7;margin-top:8px}.paper-badges{gap:5px;margin-top:10px}.badge{font-size:9px;padding:5px 6px}.disclosure{width:25px;height:25px;margin-top:0}.disclosure svg{width:14px;height:14px}.paper-body{padding:18px}.study-grid{grid-template-columns:1fr;gap:13px;padding:15px}.study-grid .wide{grid-column:auto}.study-grid p{font-size:11px}.annotation p{font-size:12px;line-height:1.85}.annotation h4{font-size:12px}.annotation.application{padding:14px}.source-link{min-height:40px;font-size:11px}.permalink{margin-left:0;flex-basis:100%;font-size:11px;min-height:35px}.review-notes>summary{min-height:36px}.page-foot{font-size:10px;padding-top:20px;margin-top:27px}}
@media(max-width:370px){.topbar-right{flex-wrap:wrap;gap:6px}.back-link{font-size:10px}.theme-switch button{padding:4px 6px}.theme-switch svg{display:none}h1{font-size:37px}.stat{padding:15px}.results-actions{margin-left:0}.filter-grid{grid-template-columns:1fr}.filter-grid label:first-child{grid-column:auto}}
@media(prefers-reduced-motion:reduce){*{scroll-behavior:auto!important;transition:none!important}}
@media print{.topbar-right,.filter-panel,.results-actions,.highlight-sources,.source-row,.review-notes{display:none!important}body{background:white;color:black}.wrap{max-width:none;padding:0}.paper,.highlight,.stat{box-shadow:none;border-color:#ddd;break-inside:avoid}.paper[hidden]{display:block!important}.paper-body{display:block}.paper-list{gap:12px}.trust-note{background:white}.page-foot{margin-top:20px}}
`;

const initialTheme = String.raw`(()=>{let choice='night';try{choice=localStorage.getItem('catmonitor.theme')||'night';}catch{}const resolved=choice==='system'?(matchMedia('(prefers-color-scheme: dark)').matches?'night':'light'):(choice==='light'?'light':'night');document.documentElement.dataset.theme=resolved;document.documentElement.style.colorScheme=resolved==='night'?'dark':'light';})();`;
const client = String.raw`
(() => {
  'use strict';
  const form = document.getElementById('filters');
  const list = document.getElementById('paper-list');
  const cards = Array.from(list.querySelectorAll('details.paper'));
  const results = document.getElementById('results-count');
  const empty = document.getElementById('empty-state');
  const sort = document.getElementById('sort');
  const fields = ['query', 'track', 'topic', 'year', 'type', 'access'];
  const inputs = Object.fromEntries(fields.map(key => [key, document.getElementById(key)]));
  const metadata = new Map(cards.map(card => [card, {
    search: card.dataset.search || '',
    topics: JSON.parse(card.dataset.topic || '[]'),
    track: card.dataset.track || '',
    year: card.dataset.year || '',
    primary: card.dataset.primary === 'true',
    access: card.dataset.access || '',
    title: card.dataset.title || ''
  }]));
  form.hidden = false;
  document.getElementById('results-actions').hidden = false;
  document.getElementById('theme-switch').hidden = false;
  const setTheme = (theme, persist) => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme === 'night' ? 'dark' : 'light';
    document.getElementById('theme-color').content = theme === 'night' ? '#000000' : '#f2f2f7';
    document.querySelectorAll('[data-theme-choice]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.themeChoice === theme)));
    if (persist) try { localStorage.setItem('catmonitor.theme', theme); } catch {}
  };
  document.querySelectorAll('[data-theme-choice]').forEach(button => button.addEventListener('click', () => setTheme(button.dataset.themeChoice, true)));
  setTheme(document.documentElement.dataset.theme === 'light' ? 'light' : 'night', false);
  const filter = () => {
    const terms = inputs.query.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    let shown = 0;
    cards.forEach(card => {
      const p = metadata.get(card);
      const match = terms.every(term => p.search.includes(term))
        && (!inputs.track.value || p.track === inputs.track.value)
        && (!inputs.topic.value || p.topics.includes(inputs.topic.value))
        && (!inputs.year.value || p.year === inputs.year.value)
        && (!inputs.type.value || (inputs.type.value === 'primary' ? p.primary : !p.primary))
        && (!inputs.access.value || p.access === inputs.access.value);
      card.hidden = !match;
      if (match) shown++;
    });
    results.textContent = 'Showing ' + shown + ' of ' + cards.length + ' papers';
    empty.hidden = shown !== 0;
  };
  const reset = () => { form.reset(); filter(); };
  form.addEventListener('submit', event => { event.preventDefault(); filter(); });
  inputs.query.addEventListener('input', filter);
  fields.filter(key => key !== 'query').forEach(key => inputs[key].addEventListener('change', filter));
  document.querySelectorAll('[data-clear]').forEach(button => button.addEventListener('click', () => { reset(); inputs.query.focus(); }));
  document.getElementById('collapse').addEventListener('click', () => cards.forEach(card => { card.open = false; }));
  const reorder = () => {
    const direction = sort.value === 'oldest' ? 1 : -1;
    const ordered = [...cards].sort((a, b) => {
      const one = metadata.get(a), two = metadata.get(b);
      if (sort.value === 'title') return one.title.localeCompare(two.title);
      return direction * (Number(one.year) - Number(two.year)) || one.title.localeCompare(two.title);
    });
    const fragment = document.createDocumentFragment();
    ordered.forEach(card => fragment.appendChild(card));
    list.appendChild(fragment);
  };
  sort.addEventListener('change', reorder);
  const revealHash = () => {
    if (!location.hash) return;
    let id; try { id = decodeURIComponent(location.hash.slice(1)); } catch { return; }
    const target = document.getElementById(id);
    const card = target && (target.matches('details.paper') ? target : target.closest('details.paper'));
    if (!card) return;
    if (card.hidden) reset();
    card.open = true;
    requestAnimationFrame(() => card.scrollIntoView({ block: 'start', behavior: 'auto' }));
  };
  window.addEventListener('hashchange', revealHash);
  document.addEventListener('click', event => {
    const anchor = event.target.closest('a[href^="#"]');
    if (anchor && anchor.hash === location.hash) requestAnimationFrame(revealHash);
  });
  reorder();
  filter();
  revealHash();
})();`;

const orderedPapers = [...papers].sort((a, b) => Number(b.year) - Number(a.year) || String(a.title).localeCompare(String(b.title)));
const html = `<!doctype html>
<html lang="en" data-theme="night">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="color-scheme" content="dark light">
  <meta name="theme-color" id="theme-color" content="#000000">
  <meta name="referrer" content="no-referrer">
  <meta name="description" content="CatMonitor's annotated feline research evidence, with study limitations, review depth and implications for care monitoring.">
  <title>Research &amp; evidence · CatMonitor</title>
  <script>${initialTheme}</script>
  <style>${style}</style>
</head>
<body>
  <a class="skip-link" href="#papers">Skip to research papers</a>
  <div class="wrap">
    <header class="topbar"><a href="/" class="brand"><span class="brand-mark">${icon('book')}</span>CatMonitor</a><div class="topbar-right"><a href="/" class="back-link">${icon('back')}Dashboard</a><div class="theme-switch" id="theme-switch" role="group" aria-label="Appearance" hidden><button type="button" data-theme-choice="night" aria-pressed="true">${icon('moon')}Night</button><button type="button" data-theme-choice="light" aria-pressed="false">${icon('sun')}Light</button></div></div></header>
    <main>
      <section aria-labelledby="research-title"><div class="hero"><p class="eyebrow">Food / Poop / Weight control</p><h1 id="research-title">Evidence, with context.</h1><p class="hero-copy">Feline health research behind better monitoring. Explore what each paper found, where the evidence stops, and what it means for CatMonitor.</p><p class="review-date"><span>Reviewed ${esc(date)}</span><span aria-hidden="true">·</span><a href="/docs/research/synthesis.md">Read the research synthesis</a></p></div>
        <dl class="stats" aria-label="Evidence review counts"><div class="stat"><dt>Papers in this review</dt><dd>${counts.total}</dd><small>Verified, distinct records</small></div><div class="stat"><dt>Original research</dt><dd>${counts.primary}</dd><small>${counts.reviewOrGuideline} reviews or guidelines separately counted</small></div><div class="stat"><dt>Relevant full-text sections</dt><dd>${counts.fullText}</dd><small>Methods, results or limitations reviewed</small></div><div class="stat"><dt>Abstract reviews</dt><dd>${counts.abstract}</dd><small>Indexed abstract examined</small></div></dl>
        <div class="trust-note">${icon('info')}<p><strong>Research informed. Not clinically validated or veterinary accredited.</strong> These papers do not validate CatMonitor or its connected devices. Paper count does not equal independent trials, and research does not replace an individualized veterinary plan.</p></div>
      </section>
      <section class="section" aria-labelledby="findings-heading"><div class="section-head"><h2 id="findings-heading">What the evidence changes</h2><p>Research findings translated into product boundaries.</p></div><div class="highlights">${(evidence.highlights || []).map(renderHighlight).join('')}</div>
        <details class="methodology" id="methods"><summary>How this review was assembled</summary><div class="methodology-body"><p>${esc(plain(evidence.methodology?.summary))}</p><h3>Scope and limitations</h3><p>${esc(plain(evidence.methodology?.limitations))}</p><dl class="track-counts">${tracks.map(track => '<div><dt>' + esc(track) + '</dt><dd>' + papers.filter(p => p.track === track).length + '</dd></div>').join('')}</dl><p>“Relevant full-text sections reviewed” means selected sections were examined. “Abstract reviewed” means the indexed abstract was read. Neither label implies clinical validation. Qualitative appraisal labels are not a formal GRADE assessment.</p><p><a href="/docs/research/evidence.json">Download the complete evidence data</a> · <a href="/docs/research/synthesis.md">Read the synthesis and decisions</a></p></div></details>
      </section>
      <section class="section" id="papers" aria-labelledby="papers-heading"><div class="section-head"><h2 id="papers-heading">Explore the papers</h2><p>Open a paper to see the finding, limitations and source.</p></div>
        <form class="filter-panel" id="filters" role="search" aria-label="Search the evidence collection" hidden><label class="search-label" for="query"><span class="sr-only">Search title, topic, author, year, DOI or PMID</span><span class="search-box">${icon('search')}<input id="query" type="search" placeholder="Search papers, topics, authors or PMID…" autocomplete="off" spellcheck="false" aria-controls="paper-list"></span></label>
          <div class="filter-grid"><label for="track"><span>Research area</span><select id="track"><option value="">All areas</option>${tracks.map(option).join('')}</select></label><label for="topic"><span>Topic</span><select id="topic"><option value="">All topics</option>${topics.map(option).join('')}</select></label><label for="year"><span>Year</span><select id="year"><option value="">All years</option>${years.map(option).join('')}</select></label><label for="type"><span>Evidence type</span><select id="type"><option value="">All paper types</option><option value="primary">Original research</option><option value="review">Reviews / guidelines</option></select></label><label for="access"><span>Material reviewed</span><select id="access"><option value="">All review depths</option><option value="full_text">Full-text sections</option><option value="abstract">Abstract</option></select></label></div>
          <div class="filter-footer"><p class="filter-help">Filters combine. Search terms must all match.</p><button class="clear-button" type="button" data-clear>Clear filters</button></div>
        </form>
        <noscript><p class="no-script">All papers are available below. JavaScript enables search, filters and the appearance switch.</p></noscript>
        <div class="results-toolbar"><p class="results-count" id="results-count" role="status" aria-live="polite" aria-atomic="true">Showing ${counts.total} of ${counts.total} papers</p><div class="results-actions" id="results-actions" hidden><button type="button" id="collapse">Collapse papers</button><label for="sort" class="sr-only">Sort papers</label><select id="sort"><option value="newest">Newest first</option><option value="oldest">Oldest first</option><option value="title">Title A–Z</option></select></div></div>
        <div class="empty-state" id="empty-state" hidden><h3>No matching papers</h3><p>Try a broader term or remove a filter.</p><button class="clear-button" type="button" data-clear>Clear all filters</button></div>
        <div class="paper-list" id="paper-list">${orderedPapers.map(renderPaper).join('\n')}</div>
      </section>
    </main>
    <footer class="page-foot"><p>CatMonitor · Food/Poop Weight Control<br>Evidence summaries support transparent decisions. They do not establish a diagnosis, prescribe a diet, or certify a device. No personal account or device data is included in this collection.</p><div class="foot-links"><a href="/">Dashboard</a><a href="/docs/research/synthesis.md">Synthesis</a><a href="#research-title">Back to top</a></div></footer>
  </div>
  <script>${client}</script>
</body>
</html>
`;
await mkdir(path.dirname(outputPath), { recursive: true });
await writeFile(outputPath, html, 'utf8');
console.log('Built research page: ' + counts.total + ' papers, ' + counts.primary + ' originals, ' + counts.fullText + ' full-text-section reviews, ' + counts.abstract + ' abstract reviews.');
