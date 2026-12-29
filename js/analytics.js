let currentSchoolId = null;

const SECTION_ORDER = ['Playgroup/Pre-Nursery', 'Nursery', 'Primary', 'Junior Secondary', 'Senior Secondary'];
const NAVY = '#1B2942';
const GOLD = '#E8A93E';
const GRID = 'rgba(0,0,0,0.06)';

// Everything the page knows about, kept so the class filter can re-render without reloading data.
let analyticsState = null;
// Every downloadable chart: { id, title, subtitle, filename, build(), height }
let chartRegistry = [];
let liveCharts = [];

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Supabase returns at most 1000 rows per request, so read big tables in pages.
async function fetchAllPages(buildQuery) {
  const PAGE = 1000;
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await buildQuery(from, from + PAGE - 1);
    if (error) return { rows, error };
    rows.push(...(data || []));
    if (!data || data.length < PAGE) break;
  }
  return { rows, error: null };
}

async function loadAnalyticsPage() {
  const { profile } = await requireSession();
  renderShell({ active: 'analytics', profile });
  currentSchoolId = profile.school_id;

  const { data: activeSession } = await supabaseClient
    .from('academic_sessions')
    .select('id, year_label, term')
    .eq('school_id', currentSchoolId)
    .eq('is_active', true)
    .maybeSingle();

  if (!activeSession) {
    document.getElementById('page-body').innerHTML = `
      <p class="page-date">Academic health</p>
      <h1 class="page-title">Analytics</h1>
      <div class="panel">
        <div class="empty-state">
          No active academic session is set. Go to <a href="academics.html">Academics</a>
          and mark a session as active to see analytics here.
        </div>
      </div>
    `;
    return;
  }

  const [resultsRes, notesRes, allNotesRes, sessionsRes, classesRes, schoolRes] = await Promise.all([
    fetchAllPages((from, to) => supabaseClient.from('results')
      .select('id, student_id, total_score, status, subjects ( name ), students ( class_id )')
      .eq('school_id', currentSchoolId).eq('session_id', activeSession.id)
      .order('id', { ascending: true }).range(from, to)),
    fetchAllPages((from, to) => supabaseClient.from('student_term_notes')
      .select('id, days_opened, days_present, students ( classes ( id, name ) )')
      .eq('school_id', currentSchoolId).eq('session_id', activeSession.id)
      .order('id', { ascending: true }).range(from, to)),
    fetchAllPages((from, to) => supabaseClient.from('student_term_notes')
      .select('id, session_id, days_opened, days_present')
      .eq('school_id', currentSchoolId)
      .order('id', { ascending: true }).range(from, to)),
    supabaseClient.from('academic_sessions').select('id, year_label, term')
      .eq('school_id', currentSchoolId).order('created_at', { ascending: true }),
    supabaseClient.from('classes').select('id, name, section').eq('school_id', currentSchoolId),
    supabaseClient.from('schools').select('name').eq('id', currentSchoolId).maybeSingle(),
  ]);

  const firstError = resultsRes.error || notesRes.error || allNotesRes.error || sessionsRes.error || classesRes.error;
  if (firstError) {
    document.getElementById('page-body').innerHTML = `
      <p class="page-date">Academic health</p>
      <h1 class="page-title">Analytics</h1>
      <div class="panel"><div class="empty-state">Could not load analytics: ${esc(firstError.message)}</div></div>`;
    return;
  }

  analyticsState = {
    session: activeSession,
    schoolName: schoolRes?.data?.name || '',
    results: resultsRes.rows,
    currentNotes: notesRes.rows,
    allNotes: allNotesRes.rows,
    allSessions: sessionsRes.data || [],
    classes: classesRes.data || [],
    view: 'all-separate',
  };
  renderAnalyticsBody();
}

// ---------- data shaping ----------

function averageOf(list) {
  return list.length ? list.reduce((a, b) => a + b, 0) / list.length : null;
}

// Subject averages, class average and pass rate for a list of scored result rows.
function summariseRows(rows) {
  const bySubject = {};
  rows.forEach((r) => {
    const name = r.subjects?.name || 'Unassigned';
    (bySubject[name] = bySubject[name] || []).push(Number(r.total_score));
  });
  const subjectAverages = Object.entries(bySubject)
    .map(([name, scores]) => ({ name, average: averageOf(scores), count: scores.length }))
    .sort((a, b) => b.average - a.average);
  const scores = rows.map((r) => Number(r.total_score));
  const average = averageOf(scores);
  const passRate = scores.length ? Math.round((scores.filter((s) => s >= 40).length / scores.length) * 100) : null;
  const students = new Set(rows.map((r) => r.student_id)).size;
  return { subjectAverages, average, passRate, students };
}

function buildClassGroups(state) {
  const classById = {};
  state.classes.forEach((c) => { classById[c.id] = c; });
  const scored = state.results.filter((r) => r.total_score !== null && r.total_score !== undefined);
  const groups = {};
  scored.forEach((r) => {
    const cid = r.students?.class_id ?? 'none';
    (groups[cid] = groups[cid] || []).push(r);
  });
  const list = Object.entries(groups).map(([cid, rows]) => {
    const cls = classById[cid];
    return { id: String(cid), name: cls?.name || 'Unassigned class', section: cls?.section || '', rows, ...summariseRows(rows) };
  });
  const sectionRank = (s) => { const i = SECTION_ORDER.indexOf(s); return i === -1 ? 99 : i; };
  list.sort((a, b) => sectionRank(a.section) - sectionRank(b.section) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  return { scored, list };
}

function bandColor(avg) {
  if (avg >= 90) return '#0E7A3B';
  if (avg >= 80) return '#2E9E4F';
  if (avg >= 75) return '#6FAE2A';
  if (avg >= 70) return '#9AB51E';
  if (avg >= 65) return '#D9A400';
  if (avg >= 60) return '#E58A00';
  if (avg >= 50) return '#EE6F12';
  if (avg >= 40) return '#E5481F';
  if (avg >= 30) return '#D32F2F';
  return '#A31515';
}

function safeFile(text) {
  return String(text).replace(/[^A-Za-z0-9 ._-]+/g, '').trim().replace(/\s+/g, '-');
}

// ---------- chart configs (shared by the on-screen charts and the PNG exports) ----------

// Writes the value at the end of every bar / point so a downloaded picture is readable on its own.
const valueLabelsPlugin = {
  id: 'valueLabels',
  afterDatasetsDraw(chart, _args, opts) {
    if (!opts || !opts.enabled) return;
    const { ctx } = chart;
    const horizontal = chart.options.indexAxis === 'y';
    const meta = chart.getDatasetMeta(0);
    ctx.save();
    ctx.fillStyle = '#1B2942';
    ctx.font = '600 12px Montserrat, Arial, sans-serif';
    meta.data.forEach((el, i) => {
      const v = chart.data.datasets[0].data[i];
      if (v === null || v === undefined) return;
      const text = Number(v).toFixed(1) + '%';
      if (horizontal) { ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillText(text, el.x + 6, el.y); }
      else { ctx.textAlign = 'center'; ctx.textBaseline = 'bottom'; ctx.fillText(text, el.x, el.y - 8); }
    });
    ctx.restore();
  },
};

function horizontalBarConfig(labels, values, colors, forExport) {
  return {
    type: 'bar',
    data: { labels, datasets: [{ data: values, backgroundColor: colors, borderRadius: 6, maxBarThickness: 28 }] },
    options: {
      indexAxis: 'y',
      responsive: !forExport,
      maintainAspectRatio: false,
      animation: forExport ? false : undefined,
      layout: { padding: { right: forExport ? 56 : 0 } },
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: (ctx) => ctx.parsed.x.toFixed(1) + '%' } },
        valueLabels: { enabled: !!forExport },
      },
      scales: {
        x: { beginAtZero: true, max: 100, grid: { color: GRID }, ticks: { callback: (v) => v + '%' } },
        y: { grid: { display: false } },
      },
    },
    plugins: [valueLabelsPlugin],
  };
}

function trendConfig(rows, forExport) {
  return {
    type: 'line',
    data: {
      labels: rows.map((r) => r.label),
      datasets: [{
        data: rows.map((r) => r.rate),
        borderColor: GOLD, backgroundColor: 'rgba(232,169,62,0.15)',
        fill: true, tension: 0.3, pointBackgroundColor: GOLD, pointRadius: 4,
      }],
    },
    options: {
      responsive: !forExport,
      maintainAspectRatio: false,
      animation: forExport ? false : undefined,
      layout: { padding: { top: forExport ? 24 : 0 } },
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: (ctx) => ctx.parsed.y.toFixed(1) + '%' } },
        valueLabels: { enabled: !!forExport },
      },
      scales: {
        y: { beginAtZero: true, max: 100, grid: { color: GRID }, ticks: { callback: (v) => v + '%' } },
        x: { grid: { display: false } },
      },
    },
    plugins: [valueLabelsPlugin],
  };
}

const barHeight = (n) => Math.max(160, n * 34);

// ---------- rendering ----------

function registerChart(def) {
  chartRegistry.push(def);
  return def.id;
}

function downloadButton(id) {
  return `<button class="btn-outline chart-download-btn" data-chart-id="${esc(id)}" onclick="downloadChartById('${esc(id)}', this)">Download PNG</button>`;
}

function renderAnalyticsBody() {
  const state = analyticsState;
  const { session, allSessions, allNotes, currentNotes } = state;
  chartRegistry = [];

  const { scored, list: classGroups } = buildClassGroups(state);
  const overall = summariseRows(scored);
  state.classGroups = classGroups;
  state.overall = overall;

  const sessionLabel = `${session.year_label} \u00b7 ${session.term}`;
  const schoolLine = state.schoolName ? `${state.schoolName} \u00b7 ` : '';

  // Register subject charts: one per class, plus the school-wide combined one
  classGroups.forEach((g) => {
    g.chartId = registerChart({
      id: `subject-class-${g.id}`,
      title: `Subject performance \u2014 ${g.name}`,
      subtitle: `${schoolLine}${sessionLabel} \u00b7 Average score per subject`,
      filename: `Subject-performance_${safeFile(g.name)}`,
      height: barHeight(g.subjectAverages.length) + 40,
      build: (forExport) => horizontalBarConfig(
        g.subjectAverages.map((s) => s.name), g.subjectAverages.map((s) => s.average),
        g.subjectAverages.map((s) => bandColor(s.average)), forExport),
    });
  });
  const combinedId = overall.subjectAverages.length ? registerChart({
    id: 'subject-school-wide',
    title: 'Subject performance \u2014 all classes combined',
    subtitle: `${schoolLine}${sessionLabel} \u00b7 Average score per subject`,
    filename: 'Subject-performance_All-classes-combined',
    height: barHeight(overall.subjectAverages.length) + 40,
    build: (forExport) => horizontalBarConfig(
      overall.subjectAverages.map((s) => s.name), overall.subjectAverages.map((s) => s.average),
      overall.subjectAverages.map((s) => bandColor(s.average)), forExport),
  }) : null;

  // Attendance trend across terms
  const bySession = {};
  allNotes.forEach((n) => {
    if (n.days_opened === null || n.days_present === null) return;
    if (!bySession[n.session_id]) bySession[n.session_id] = { opened: 0, present: 0 };
    bySession[n.session_id].opened += n.days_opened;
    bySession[n.session_id].present += n.days_present;
  });
  const trendRows = allSessions.map((s) => {
    const agg = bySession[s.id];
    const rate = agg && agg.opened > 0 ? (agg.present / agg.opened) * 100 : null;
    return { label: `${s.year_label} \u00b7 ${s.term}`, rate };
  }).filter((r) => r.rate !== null);
  if (trendRows.length) {
    registerChart({
      id: 'attendance-trend', title: 'Attendance trend across terms',
      subtitle: `${schoolLine}Attendance rate per term`, filename: 'Attendance-trend-across-terms',
      height: 300, build: (forExport) => trendConfig(trendRows, forExport),
    });
  }

  // Attendance by class, current term
  const byClass = {};
  currentNotes.forEach((n) => {
    if (n.days_opened === null || n.days_present === null) return;
    const className = n.students?.classes?.name || 'Unassigned';
    if (!byClass[className]) byClass[className] = { opened: 0, present: 0 };
    byClass[className].opened += n.days_opened;
    byClass[className].present += n.days_present;
  });
  const classRows = Object.entries(byClass).map(([name, agg]) => ({
    name, rate: agg.opened > 0 ? (agg.present / agg.opened) * 100 : 0,
  })).sort((a, b) => b.rate - a.rate);
  if (classRows.length) {
    registerChart({
      id: 'attendance-by-class', title: 'Attendance by class',
      subtitle: `${schoolLine}${sessionLabel} \u00b7 Attendance rate per class`, filename: 'Attendance-by-class',
      height: barHeight(classRows.length) + 40,
      build: (forExport) => horizontalBarConfig(classRows.map((r) => r.name), classRows.map((r) => r.rate), classRows.map(() => NAVY), forExport),
    });
  }

  const trendChartHtml = trendRows.length
    ? `<div style="height: 220px;"><canvas id="canvas-attendance-trend"></canvas></div>`
    : `<div class="empty-state">No attendance data recorded yet. Enter days opened/present on the Academics page.</div>`;
  const classChartHtml = classRows.length
    ? `<div style="height: ${barHeight(classRows.length)}px;"><canvas id="canvas-attendance-by-class"></canvas></div>`
    : `<div class="empty-state">No attendance data recorded yet for this term.</div>`;

  const viewOptions = [
    `<option value="all-separate">Every class (separate charts)</option>`,
    ...classGroups.map((g) => `<option value="class:${esc(g.id)}">${esc(g.name)}</option>`),
    ...(combinedId ? [`<option value="school-wide">All classes combined</option>`] : []),
  ].join('');

  document.getElementById('page-body').innerHTML = `
    <p class="page-date">${esc(sessionLabel)}</p>
    <h1 class="page-title">Analytics</h1>
    <p class="page-subtitle">Patterns worth noticing across the current academic session.</p>

    <div class="session-banner">
      <p class="eyebrow">Current session average</p>
      <div class="session-title">${overall.average !== null ? overall.average.toFixed(1) + '%' : '&mdash;'}</div>
      ${overall.passRate !== null ? `<div class="progress-row"><span>Pass rate</span><span>${overall.passRate}%</span></div>
      <div class="progress-track"><div class="progress-fill" style="width:${overall.passRate}%"></div></div>` : ''}
    </div>

    <div class="panel analytics-toolbar">
      <div class="field" style="margin:0; flex:1; min-width:220px;">
        <label for="analytics-view">Subject performance view</label>
        <select id="analytics-view" onchange="onAnalyticsViewChange()">${viewOptions}</select>
      </div>
      <button class="btn-primary" id="download-report-btn" onclick="downloadReportDocx(this)" ${chartRegistry.length ? '' : 'disabled'}>
        Download report (Word)
      </button>
      <button class="btn-outline" id="download-all-btn" onclick="downloadAllCharts(this)" ${chartRegistry.length ? '' : 'disabled'}>
        Images only (.zip)
      </button>
    </div>

    <div id="subject-section"></div>

    <div class="panel">
      <div class="chart-panel-head">
        <div><p class="eyebrow">Attendance</p><h3 class="panel-title">Trend across terms</h3></div>
        ${trendRows.length ? downloadButton('attendance-trend') : ''}
      </div>
      ${trendChartHtml}
    </div>

    <div class="panel">
      <div class="chart-panel-head">
        <div><p class="eyebrow">Attendance</p><h3 class="panel-title">By class this term</h3></div>
        ${classRows.length ? downloadButton('attendance-by-class') : ''}
      </div>
      ${classChartHtml}
    </div>
  `;

  const sel = document.getElementById('analytics-view');
  if ([...sel.options].some((o) => o.value === state.view)) sel.value = state.view; else state.view = 'all-separate';

  renderSubjectSection();
  drawLiveChart('attendance-trend', 'canvas-attendance-trend');
  drawLiveChart('attendance-by-class', 'canvas-attendance-by-class');
}

function onAnalyticsViewChange() {
  analyticsState.view = document.getElementById('analytics-view').value;
  renderSubjectSection();
}

function focusHtml(group) {
  if (!group.subjectAverages.length || group.average === null) return '';
  const strongest = group.subjectAverages[0];
  const below = group.subjectAverages.filter((s) => s.average < group.average - 5).reverse();
  const rows = [`
    <div class="queue-row">
      <span><span class="queue-dot" style="background:#3A7D44"></span>${esc(strongest.name)}</span>
      <span class="text-muted">Strongest subject &mdash; ${strongest.average.toFixed(1)}%</span>
    </div>`];
  below.forEach((s) => rows.push(`
    <div class="queue-row">
      <span><span class="queue-dot" style="background:#C97B3D"></span>${esc(s.name)}</span>
      <span class="text-muted">${(group.average - s.average).toFixed(1)} points below class average</span>
    </div>`));
  return `<p class="eyebrow" style="margin:16px 0 4px;">Where to focus next</p>${rows.join('')}`;
}

function subjectCardHtml(group, chartId, heading) {
  if (!group.subjectAverages.length) return '';
  return `
    <div class="panel subject-class-panel">
      <div class="chart-panel-head">
        <div>
          <p class="eyebrow">${esc(group.section || 'Subject performance')}</p>
          <h3 class="panel-title">${esc(heading)}</h3>
          <p class="text-muted" style="margin:2px 0 0; font-size:12.5px;">
            Class average <strong>${group.average !== null ? group.average.toFixed(1) + '%' : '&mdash;'}</strong>
            &middot; Pass rate <strong>${group.passRate !== null ? group.passRate + '%' : '&mdash;'}</strong>
            ${group.students ? `&middot; ${group.students} student${group.students === 1 ? '' : 's'}` : ''}
          </p>
        </div>
        ${downloadButton(chartId)}
      </div>
      <div style="height: ${barHeight(group.subjectAverages.length)}px;"><canvas id="canvas-${esc(chartId)}"></canvas></div>
      ${focusHtml(group)}
    </div>`;
}

function renderSubjectSection() {
  const state = analyticsState;
  const host = document.getElementById('subject-section');
  // Remove only the subject charts that are on screen now
  liveCharts = liveCharts.filter((c) => {
    if (String(c.canvasId || '').startsWith('canvas-subject-')) { c.chart.destroy(); return false; }
    return true;
  });

  if (!state.classGroups.length) {
    host.innerHTML = `<div class="panel"><p class="eyebrow">By subject</p><h3 class="panel-title">Average score</h3>
      <div class="empty-state">No scored results yet for this session.</div></div>`;
    return;
  }

  let html = '';
  let shown = [];
  if (state.view === 'school-wide') {
    html = subjectCardHtml({ ...state.overall, section: 'Whole school' }, 'subject-school-wide', 'All classes combined');
    shown = ['subject-school-wide'];
  } else if (state.view.startsWith('class:')) {
    const g = state.classGroups.find((x) => `class:${x.id}` === state.view);
    if (g) { html = subjectCardHtml(g, g.chartId, g.name); shown = [g.chartId]; }
  } else {
    html = state.classGroups.map((g) => subjectCardHtml(g, g.chartId, g.name)).join('');
    shown = state.classGroups.map((g) => g.chartId);
  }
  host.innerHTML = html;
  shown.forEach((id) => drawLiveChart(id, `canvas-${id}`));
}

function drawLiveChart(chartId, canvasId) {
  const canvas = document.getElementById(canvasId);
  const def = chartRegistry.find((c) => c.id === chartId);
  if (!canvas || !def) return;
  liveCharts = liveCharts.filter((c) => {
    if (c.canvasId === canvasId) { c.chart.destroy(); return false; }
    return true;
  });
  liveCharts.push({ canvasId, chart: new Chart(canvas, def.build(false)) });
}

// ---------- downloads ----------

// Draws the chart at high resolution off-screen and wraps it in a titled, white-background picture.
async function chartPngBlob(def) {
  const W = 1000;
  const H = def.height;
  const scale = 2;
  const chartCanvas = document.createElement('canvas');
  chartCanvas.width = W; chartCanvas.height = H;
  const holder = document.createElement('div');
  holder.style.cssText = `position:fixed; left:-10000px; top:0; width:${W}px; height:${H}px;`;
  holder.appendChild(chartCanvas);
  document.body.appendChild(holder);

  const cfg = def.build(true);
  cfg.options.responsive = false;
  cfg.options.devicePixelRatio = scale;
  const chart = new Chart(chartCanvas, cfg);
  chart.resize(W, H);
  chart.update('none');

  const HEAD = 84, FOOT = 34, PAD = 24;
  const out = document.createElement('canvas');
  out.width = (W + PAD * 2) * scale;
  out.height = (HEAD + H + FOOT) * scale;
  const ctx = out.getContext('2d');
  ctx.scale(scale, scale);
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.fillStyle = NAVY;
  ctx.fillRect(0, 0, W + PAD * 2, 6);
  ctx.fillStyle = NAVY;
  ctx.textBaseline = 'alphabetic';
  ctx.font = '700 24px Lora, Georgia, serif';
  ctx.fillText(def.title, PAD, 44);
  ctx.fillStyle = '#6B7280';
  ctx.font = '500 13px Montserrat, Arial, sans-serif';
  ctx.fillText(def.subtitle, PAD, 66);
  ctx.fillStyle = GOLD;
  ctx.fillRect(PAD, 74, 64, 3);
  ctx.drawImage(chartCanvas, PAD, HEAD, W, H);
  ctx.fillStyle = '#9CA3AF';
  ctx.font = '500 11px Montserrat, Arial, sans-serif';
  ctx.fillText('Generated ' + new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }), PAD, HEAD + H + 22);

  chart.destroy();
  holder.remove();
  return new Promise((resolve) => out.toBlob((b) => resolve(b), 'image/png'));
}

function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

async function downloadChartById(chartId, btn) {
  const def = chartRegistry.find((c) => c.id === chartId);
  if (!def) return;
  const original = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Preparing...'; }
  try {
    saveBlob(await chartPngBlob(def), def.filename + '.png');
  } catch (err) {
    alert('Could not create the image: ' + (err.message || err));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = original; }
  }
}

// Every class chart + the attendance charts, as one .zip (falls back to separate files if the zip library is unavailable).
async function downloadAllCharts(btn) {
  const defs = chartRegistry.filter((c) => c.id !== 'subject-school-wide');
  if (!defs.length) return;
  const original = btn.textContent;
  btn.disabled = true;
  try {
    const stamp = safeFile(analyticsState.session.year_label.replace(/[\/]/g, '-') + '_' + analyticsState.session.term);
    if (typeof JSZip !== 'undefined') {
      const zip = new JSZip();
      for (let i = 0; i < defs.length; i++) {
        btn.textContent = `Preparing ${i + 1} of ${defs.length}...`;
        zip.file(`${String(i + 1).padStart(2, '0')}_${defs[i].filename}.png`, await chartPngBlob(defs[i]));
      }
      btn.textContent = 'Zipping...';
      saveBlob(await zip.generateAsync({ type: 'blob' }), `Analytics-charts_${stamp}.zip`);
    } else {
      for (let i = 0; i < defs.length; i++) {
        btn.textContent = `Preparing ${i + 1} of ${defs.length}...`;
        saveBlob(await chartPngBlob(defs[i]), defs[i].filename + '.png');
        await new Promise((r) => setTimeout(r, 400));
      }
    }
  } catch (err) {
    alert('Could not download the charts: ' + (err.message || err));
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
}

// ---------- Word report ----------
// Builds a real .docx (no extra library beyond JSZip): title, every chart with its figures,
// and a shaded "My observation" box under each one for the reader's own comments.

const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';

function wRun(text, rpr) {
  return `<w:r>${rpr ? `<w:rPr>${rpr}</w:rPr>` : ''}<w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
}
function wPara(inner, ppr) {
  return `<w:p>${ppr ? `<w:pPr>${ppr}</w:pPr>` : ''}${inner}</w:p>`;
}
function wHeading(text, level) {
  return wPara(wRun(text), `<w:pStyle w:val="Heading${level}"/>`);
}
function wImage(rid, id, cx, cy) {
  return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="Chart ${id}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="chart${id}.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
}
// A shaded box the reader types their own understanding into.
function wObservationBox(prompt) {
  const box = '<w:pBdr><w:left w:val="single" w:sz="24" w:space="8" w:color="C9962B"/></w:pBdr><w:shd w:val="clear" w:color="auto" w:fill="F5F1EA"/><w:ind w:left="200"/>';
  return wPara(wRun('My observation', '<w:b/><w:color w:val="1B2942"/><w:sz w:val="20"/>'), `<w:keepNext/>${box}<w:spacing w:before="160" w:after="0"/>`)
    + wPara(wRun(prompt, '<w:i/><w:color w:val="8A8F98"/>'), `<w:keepNext/>${box}<w:spacing w:before="0" w:after="60" w:line="300" w:lineRule="auto"/>`)
    + wPara('', `${box}<w:spacing w:before="0" w:after="280" w:line="300" w:lineRule="auto"/>`);
}
function pngSize(bytes) {
  const v = new DataView(bytes);
  return { w: v.getUint32(16), h: v.getUint32(20) };
}

function focusText(group) {
  if (!group.subjectAverages.length || group.average === null) return '';
  const strongest = group.subjectAverages[0];
  const below = group.subjectAverages.filter((s) => s.average < group.average - 5).reverse();
  let t = `Strongest subject: ${strongest.name} (${strongest.average.toFixed(1)}%).`;
  if (below.length) t += ` Needs attention: ${below.map((s) => `${s.name} (${(group.average - s.average).toFixed(1)} points below the class average)`).join('; ')}.`;
  return t;
}

async function buildReportDocx(onProgress) {
  const st = analyticsState;
  const files = [];       // { rid, name, bytes }
  const body = [];
  let imgId = 0;
  const MAX_CX = 5940000; // 16.5 cm
  const defsById = Object.fromEntries(chartRegistry.map((d) => [d.id, d]));

  async function addChart(def) {
    onProgress && onProgress(files.length + 1);
    const blob = await chartPngBlob(def);
    const bytes = await blob.arrayBuffer();
    const { w, h } = pngSize(bytes);
    imgId += 1;
    const rid = `rIdImg${imgId}`;
    files.push({ rid, name: `chart${imgId}.png`, bytes });
    const cx = MAX_CX;
    const cy = Math.round(MAX_CX * h / w);
    body.push(wPara(wImage(rid, imgId, cx, cy), '<w:keepNext/><w:spacing w:before="120" w:after="60"/><w:jc w:val="center"/>'));
  }
  const note = (text) => body.push(wPara(wRun(text, '<w:color w:val="4B5563"/><w:sz w:val="21"/>'), '<w:keepNext/><w:spacing w:before="0" w:after="80"/>'));
  const dateText = new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
  const sessionLabel = `${st.session.year_label} \u00b7 ${st.session.term}`;

  // Title block
  body.push(wPara(wRun(st.schoolName || 'School'), '<w:pStyle w:val="Title"/>'));
  body.push(wPara(wRun('Academic Analytics Report'), '<w:pStyle w:val="Subtitle"/>'));
  body.push(wPara(wRun(`${sessionLabel}   |   Prepared ${dateText}`, '<w:color w:val="6B7280"/><w:sz w:val="21"/>'), '<w:pBdr><w:bottom w:val="single" w:sz="12" w:space="6" w:color="C9962B"/></w:pBdr><w:spacing w:after="240"/>'));

  // Overview
  body.push(wHeading('Overview', 1));
  const o = st.overall;
  note(`Session average: ${o.average !== null ? o.average.toFixed(1) + '%' : '\u2014'}   |   Pass rate: ${o.passRate !== null ? o.passRate + '%' : '\u2014'}   |   Classes with results: ${st.classGroups.length}`);
  if (defsById['subject-school-wide']) {
    body.push(wHeading('Subject performance \u2014 all classes combined', 2));
    await addChart(defsById['subject-school-wide']);
  }
  body.push(wObservationBox('Write your overall understanding of the school\u2019s performance here (one or two paragraphs).'));

  // One section per class
  if (st.classGroups.length) body.push(wHeading('Subject performance by class', 1));
  for (const g of st.classGroups) {
    body.push(wHeading(g.name, 2));
    note(`Class average ${g.average !== null ? g.average.toFixed(1) + '%' : '\u2014'}   |   Pass rate ${g.passRate !== null ? g.passRate + '%' : '\u2014'}   |   ${g.students} student${g.students === 1 ? '' : 's'}${g.section ? '   |   ' + g.section : ''}`);
    await addChart(defsById[g.chartId]);
    const f = focusText(g);
    if (f) body.push(wPara(wRun(f, '<w:sz w:val="20"/>'), '<w:keepNext/><w:spacing w:before="0" w:after="60"/>'));
    body.push(wObservationBox(`Write your understanding of ${g.name}\u2019s performance here.`));
  }

  // Attendance
  if (defsById['attendance-trend'] || defsById['attendance-by-class']) {
    body.push(wPara('', '<w:pageBreakBefore/>'));
    body.push(wHeading('Attendance', 1));
  }
  if (defsById['attendance-trend']) {
    body.push(wHeading('Trend across terms', 2));
    await addChart(defsById['attendance-trend']);
    body.push(wObservationBox('Write your understanding of the attendance trend here.'));
  }
  if (defsById['attendance-by-class']) {
    body.push(wHeading('Attendance by class this term', 2));
    await addChart(defsById['attendance-by-class']);
    body.push(wObservationBox('Write your understanding of attendance across classes here.'));
  }

  // Closing
  body.push(wHeading('Conclusion and recommendations', 1));
  body.push(wObservationBox('Write your conclusion and what the school should do next here.'));

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W_NS}><w:body>${body.join('')}<w:sectPr><w:footerReference w:type="default" r:id="rIdFooter"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="567" w:footer="567" w:gutter="0"/></w:sectPr></w:body></w:document>`;

  const footerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr ${W_NS}>${wPara(wRun(`${st.schoolName ? st.schoolName + '  |  ' : ''}Analytics report  |  Page `, '<w:color w:val="8A8F98"/><w:sz w:val="16"/>') + '<w:r><w:rPr><w:color w:val="8A8F98"/><w:sz w:val="16"/></w:rPr><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:rPr><w:color w:val="8A8F98"/><w:sz w:val="16"/></w:rPr><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:rPr><w:color w:val="8A8F98"/><w:sz w:val="16"/></w:rPr><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:rPr><w:color w:val="8A8F98"/><w:sz w:val="16"/></w:rPr><w:t>1</w:t></w:r><w:r><w:rPr><w:color w:val="8A8F98"/><w:sz w:val="16"/></w:rPr><w:fldChar w:fldCharType="end"/></w:r>', '<w:jc w:val="center"/>')}</w:ftr>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${W_NS}>
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-GB"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:before="0" w:after="40"/></w:pPr><w:rPr><w:rFonts w:ascii="Cambria" w:hAnsi="Cambria"/><w:b/><w:color w:val="1B2942"/><w:sz w:val="52"/><w:szCs w:val="52"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Subtitle"><w:name w:val="Subtitle"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="60"/></w:pPr><w:rPr><w:color w:val="C9962B"/><w:b/><w:spacing w:val="40"/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:pBdr><w:bottom w:val="single" w:sz="8" w:space="3" w:color="C9962B"/></w:pBdr><w:spacing w:before="360" w:after="140"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:rFonts w:ascii="Cambria" w:hAnsi="Cambria"/><w:b/><w:color w:val="1B2942"/><w:sz w:val="34"/><w:szCs w:val="34"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="280" w:after="60"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:color w:val="1B2942"/><w:sz w:val="27"/><w:szCs w:val="27"/></w:rPr></w:style>
</w:styles>`;

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/></Types>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rIdFooter" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>${files.map((f) => `<Relationship Id="${f.rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${f.name}"/>`).join('')}</Relationships>`;

  const zip = new JSZip();
  zip.file('[Content_Types].xml', contentTypes);
  zip.file('_rels/.rels', rootRels);
  zip.file('word/document.xml', documentXml);
  zip.file('word/styles.xml', stylesXml);
  zip.file('word/footer1.xml', footerXml);
  zip.file('word/_rels/document.xml.rels', docRels);
  files.forEach((f) => zip.file(`word/media/${f.name}`, f.bytes));
  return zip.generateAsync({ type: 'blob', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', compression: 'DEFLATE' });
}

async function downloadReportDocx(btn) {
  if (typeof JSZip === 'undefined') {
    alert('The document builder could not load (check your internet connection), so the Word report is unavailable. Use "Images only" instead.');
    return;
  }
  const original = btn.textContent;
  btn.disabled = true;
  try {
    const total = chartRegistry.length;
    const blob = await buildReportDocx((n) => { btn.textContent = `Building report... ${Math.min(n, total)} of ${total}`; });
    const stamp = safeFile(analyticsState.session.year_label.replace(/[\/]/g, '-') + '_' + analyticsState.session.term);
    saveBlob(blob, `Analytics-report_${stamp}.docx`);
  } catch (err) {
    alert('Could not build the report: ' + (err.message || err));
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
}


loadAnalyticsPage();
