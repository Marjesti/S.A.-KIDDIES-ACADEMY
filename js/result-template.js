let currentSchoolId = null;
let schoolInfo = {};
let activeSession = null;
let currentClasses = [];
let selectedClassId = null;
let classStudents = [];
let classResults = [];
let classNotes = [];

function gradeFor(total) {
  if (total === null || total === undefined) return '';
  if (total >= 90) return 'A+';
  if (total >= 80) return 'A';
  if (total >= 75) return 'B2';
  if (total >= 70) return 'B3';
  if (total >= 65) return 'C4';
  if (total >= 60) return 'C5';
  if (total >= 50) return 'C6';
  if (total >= 40) return 'D7';
  if (total >= 30) return 'E8';
  return 'F9';
}

function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

async function loadResultTemplatePage() {
  const { profile } = await requireSession();
  renderShell({ active: 'result-template', profile });
  currentSchoolId = profile.school_id;

  const [{ data: school }, { data: session }, { data: classes }] = await Promise.all([
    supabaseClient.from('schools').select('name, address, phone, logo_url, stamp_url, principal_signature_url, headteacher_signature_url').eq('id', currentSchoolId).single(),
    supabaseClient.from('academic_sessions').select('id, year_label, term').eq('school_id', currentSchoolId).eq('is_active', true).maybeSingle(),
    supabaseClient.from('classes').select('id, name, section').eq('school_id', currentSchoolId).order('name'),
  ]);
  schoolInfo = school || {};
  activeSession = session;
  currentClasses = classes || [];

  renderPageShell();
}

function renderPageShell() {
  if (!activeSession) {
    document.getElementById('page-body').innerHTML = `
      <p class="page-date">Result template</p>
      <h1 class="page-title">Result template</h1>
      <div class="panel"><div class="empty-state">No active academic session is set. Go to <a href="academics.html">Academics</a> first.</div></div>
    `;
    return;
  }

  const classOptions = currentClasses.map((c) => `<option value="${c.id}">${c.name}</option>`).join('');

  document.getElementById('page-body').innerHTML = `
    <p class="page-date">${activeSession.year_label} &middot; ${activeSession.term}</p>
    <h1 class="page-title">Result template</h1>
    <p class="page-subtitle">Pick a class to view report cards, print one, or download the whole class at once.</p>

    <div class="panel">
      <div class="form-grid">
        <div class="field">
          <label for="class-select">Class</label>
          <select id="class-select" onchange="onClassChange()">
            <option value="">Select a class</option>
            ${classOptions}
          </select>
        </div>
      </div>
      <div id="class-actions" style="display:none;">
        <div class="panel-toolbar">
          <button class="btn-outline" onclick="downloadWholeClass()">Download/print whole class</button>
        </div>
        <div id="student-list"></div>
      </div>
    </div>

    <div id="report-card-container"></div>
    <div id="bulk-share-container"></div>
  `;
}

async function onClassChange() {
  selectedClassId = document.getElementById('class-select').value;
  document.getElementById('report-card-container').innerHTML = '';
  const bulkShare = document.getElementById('bulk-share-container');
  if (bulkShare) bulkShare.innerHTML = '';
  if (!selectedClassId) { document.getElementById('class-actions').style.display = 'none'; return; }

  document.getElementById('class-actions').style.display = 'block';
  document.getElementById('student-list').innerHTML = `<div class="empty-state">Loading class...</div>`;

  const { data: students, error: studentsError } = await supabaseClient
    .from('students').select('id, name, admission_no, guardian_phone')
    .eq('class_id', selectedClassId).order('name');
  if (studentsError) {
    document.getElementById('student-list').innerHTML = `<div class="empty-state">Could not load students: ${escapeHtml(studentsError.message)}</div>`;
    return;
  }
  classStudents = students || [];
  const studentIdList = classStudents.map((s) => s.id);
  if (!studentIdList.length) { classResults = []; classNotes = []; renderStudentList(); return; }

  // Fetch ONLY this class's results/notes, in pages (Supabase caps a request at 1000 rows).
  const [resultsRes, notesRes] = await Promise.all([
    fetchAllPages((from, to) => supabaseClient.from('results')
      .select('student_id, subject_id, ca_score, exam_score, total_score, grade, status, subjects ( id, name )')
      .eq('school_id', currentSchoolId).eq('session_id', activeSession.id)
      .in('student_id', studentIdList)
      .order('id', { ascending: true }).range(from, to)),
    fetchAllPages((from, to) => supabaseClient.from('student_term_notes').select('*')
      .eq('school_id', currentSchoolId).eq('session_id', activeSession.id)
      .in('student_id', studentIdList)
      .order('id', { ascending: true }).range(from, to)),
  ]);

  if (resultsRes.error || notesRes.error) {
    const msg = (resultsRes.error || notesRes.error).message;
    document.getElementById('student-list').innerHTML = `<div class="empty-state">Could not load results: ${escapeHtml(msg)}</div>`;
    return;
  }

  // Match status ignoring case/spaces, same as the rest of the app
  classResults = resultsRes.rows.filter((r) => String(r.status ?? '').trim().toLowerCase() === 'published');
  classNotes = notesRes.rows;

  // Who has already been sent this term's result on WhatsApp (table is optional: ignored if the v40 update has not been run)
  window._shareLogByStudent = {};
  if (studentIdList.length) {
    const logRes = await supabaseClient.from('result_share_log')
      .select('student_id, sent_by_name, sent_at').eq('session_id', activeSession.id)
      .in('student_id', studentIdList).order('sent_at', { ascending: false });
    if (!logRes.error) (logRes.data || []).forEach((l) => { if (!window._shareLogByStudent[l.student_id]) window._shareLogByStudent[l.student_id] = l; });
  }

  renderStudentList();
}

// Runs a ranged query repeatedly until every row has been fetched.
async function fetchAllPages(buildQuery) {
  const PAGE = 1000;
  const rows = [];
  if (!buildQuery) return { rows, error: null };
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await buildQuery(from, from + PAGE - 1);
    if (error) return { rows, error };
    rows.push(...(data || []));
    if (!data || data.length < PAGE) break;
  }
  return { rows, error: null };
}

function computeClassStats() {
  // Per-subject stats across the whole class: highest, lowest, and each student's rank
  const bySubject = {};
  classResults.forEach((r) => {
    const key = r.subject_id;
    if (!bySubject[key]) bySubject[key] = [];
    bySubject[key].push(r);
  });

  const subjectStats = {};
  Object.entries(bySubject).forEach(([subjectId, rows]) => {
    const scored = rows.filter((r) => r.total_score !== null).sort((a, b) => b.total_score - a.total_score);
    const highest = scored.length ? scored[0].total_score : null;
    const lowest = scored.length ? scored[scored.length - 1].total_score : null;
    const ranks = {};
    let rank = 0, prevScore = null, seen = 0;
    scored.forEach((r) => {
      seen++;
      if (r.total_score !== prevScore) { rank = seen; prevScore = r.total_score; }
      ranks[r.student_id] = rank;
    });
    subjectStats[subjectId] = { highest, lowest, ranks };
  });

  // Overall per-student total/average, and class-wide rank + highest/lowest average
  const byStudent = {};
  classResults.forEach((r) => {
    if (!byStudent[r.student_id]) byStudent[r.student_id] = [];
    if (r.total_score !== null) byStudent[r.student_id].push(Number(r.total_score));
  });
  const studentTotals = Object.entries(byStudent).map(([studentId, scores]) => ({
    studentId: Number(studentId),
    total: scores.reduce((a, b) => a + b, 0),
    average: scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null,
  })).sort((a, b) => (b.average ?? -1) - (a.average ?? -1));

  const overallRanks = {};
  let rank = 0, prevAvg = null, seen = 0;
  studentTotals.forEach((s) => {
    seen++;
    if (s.average !== prevAvg) { rank = seen; prevAvg = s.average; }
    overallRanks[s.studentId] = rank;
  });

  const averages = studentTotals.map((s) => s.average).filter((a) => a !== null);
  const highestAvg = averages.length ? Math.max(...averages) : null;
  const lowestAvg = averages.length ? Math.min(...averages) : null;

  return { subjectStats, studentTotals, overallRanks, highestAvg, lowestAvg };
}

function renderStudentList() {
  const html = classStudents.length ? classStudents.map((s) => `
    <div class="queue-row" style="cursor:pointer;" onclick="showReportCard(${s.id})">
      <span>${s.name}${sentMarkHtml(s.id)}</span>
      <span class="text-muted">${s.admission_no || ''}</span>
    </div>
  `).join('') : `<div class="empty-state">No students in this class yet.</div>`;

  document.getElementById('student-list').innerHTML = html;
}

async function getOrCreateToken(studentId) {
  const { data: existing } = await supabaseClient
    .from('report_verifications').select('token')
    .eq('student_id', studentId).eq('session_id', activeSession.id).maybeSingle();
  if (existing) return existing.token;

  const { data: created, error } = await supabaseClient
    .from('report_verifications')
    .insert({ school_id: currentSchoolId, student_id: studentId, session_id: activeSession.id })
    .select('token').single();
  return error ? null : created.token;
}

// Grade -> colour class (green for A+ down to red for F9). Falls back to the first letter.
function gradeClass(grade) {
  const g = String(grade || '').trim().toUpperCase();
  const map = { 'A+': 'ap', 'A': 'a', 'B2': 'b2', 'B3': 'b3', 'C4': 'c4', 'C5': 'c5', 'C6': 'c6', 'D7': 'd7', 'E8': 'e8', 'F9': 'f9' };
  if (map[g]) return map[g];
  const byLetter = { A: 'a', B: 'b2', C: 'c5', D: 'd7', E: 'e8', F: 'f9' };
  return byLetter[g.charAt(0)] || '';
}

function reportCardHtml(student, stats, token, verifyUrl) {
  const studentResults = classResults.filter((r) => r.student_id === student.id);
  const totals = stats.studentTotals.find((t) => t.studentId === student.id);
  const overallPosition = stats.overallRanks[student.id];
  const notes = classNotes.find((n) => n.student_id === student.id) || {};
  const className = currentClasses.find((c) => String(c.id) === String(selectedClassId))?.name || '';

  const rowsHtml = studentResults.length ? studentResults.map((r) => {
    const subjStats = stats.subjectStats[r.subject_id] || {};
    const grade = r.grade || gradeFor(r.total_score);
    const gc = gradeClass(grade);
    return `
      <tr>
        <td class="subj">${escapeHtml(r.subjects?.name || '')}</td>
        <td>${r.ca_score ?? '--'}</td>
        <td>${r.exam_score ?? '--'}</td>
        <td class="tot ${gc ? 't-' + gc : ''}">${r.total_score ?? '--'}</td>
        <td>${grade ? `<span class="grade ${gc ? 'g-' + gc : ''}">${escapeHtml(grade)}</span>` : '--'}</td>
        <td>${subjStats.ranks?.[student.id] ? ordinal(subjStats.ranks[student.id]) : '--'}</td>
        <td>${subjStats.highest ?? '--'}</td>
        <td>${subjStats.lowest ?? '--'}</td>
      </tr>`;
  }).join('') : `<tr><td colspan="8" style="text-align:center; padding:20px;">No published results yet.</td></tr>`;

  const behaviorRow = (label, field) => `
    <tr><td>${label}</td><td style="text-align:center;">${notes[field] ?? '--'}</td></tr>`;

  const gradeScale = [['90 - 100', 'A+'], ['80 - 89', 'A'], ['75 - 79', 'B2'], ['70 - 74', 'B3'], ['65 - 69', 'C4'], ['60 - 64', 'C5'], ['50 - 59', 'C6'], ['40 - 49', 'D7'], ['30 - 39', 'E8'], ['0 - 29', 'F9']]
    .map(([range, g]) => `<tr><td>${range}</td><td><span class="grade sm g-${gradeClass(g)}">${g}</span></td></tr>`).join('');

  const cls = currentClasses.find((c) => String(c.id) === String(selectedClassId));
  const section = String(cls?.section || '').toLowerCase();
  const isPrimary = section.includes('primary') || section.includes('nursery') || section.includes('pre-nursery') || section.includes('playgroup') || section === 'nur';
  const signatureUrl = isPrimary ? schoolInfo.headteacher_signature_url : schoolInfo.principal_signature_url;
  const signatoryLabel = isPrimary ? 'Headteacher' : 'Principal';

  return `
    <div class="report-card" data-student-id="${student.id}">
      <div class="report-header">
        <div class="report-logo">${schoolInfo.logo_url ? `<img src="${escapeAttribute(schoolInfo.logo_url)}${schoolInfo.logo_url.includes('?') ? '&' : '?'}cb=${Date.now()}" alt="logo">` : ''}</div>
        <div class="report-header-text">
          <h1>${escapeHtml(schoolInfo.name || 'School Name')}</h1>
          ${schoolInfo.address ? `<p class="report-address">${escapeHtml(schoolInfo.address)}</p>` : ''}
          ${schoolInfo.phone ? `<p class="report-phone">Tel.: ${escapeHtml(schoolInfo.phone)}</p>` : ''}
        </div>
      </div>
      <h2 class="report-title"><span>REPORT SHEET</span></h2>
      <p class="report-subtitle">${escapeHtml(activeSession.year_label)} Academic Session &middot; ${escapeHtml(activeSession.term)}</p>

      <div class="report-body">
      <div class="report-meta">
        <div><label>Student name</label><b>${escapeHtml(student.name)}</b></div>
        <div><label>Class</label><b>${escapeHtml(className)}</b></div>
        <div><label>Position</label><b>${overallPosition ? ordinal(overallPosition) : '--'}</b></div>
        <div><label>Term</label><b>${escapeHtml(activeSession.term)}</b></div>
      </div>

      <div class="report-table-scroll">
      <table class="report-table">
        <thead>
          <tr>
            <th>SUBJECT</th><th>C.A</th><th>EXAM</th><th>TOTAL</th><th>GRADE</th>
            <th>POSITION</th><th>HIGHEST</th><th>LOWEST</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
      </div>

      <div class="report-footer-grid">
        <div class="report-panel">
          <p class="report-panel-title">BEHAVIOUR</p>
          <table class="behavior-table">
            ${behaviorRow('Punctuality', 'punctuality')}
            ${behaviorRow('Attendance', 'attendance_rating')}
            ${behaviorRow('Neatness', 'neatness')}
            ${behaviorRow('Handwriting', 'handwriting')}
            ${behaviorRow('Politeness', 'politeness')}
            ${behaviorRow('Initiative', 'initiative')}
            ${behaviorRow('Attitude to school', 'attitude_to_school')}
          </table>
          <p class="report-keys">Keys: Excellent = 5, V.Good = 4, Good = 3, Average = 2, Poor = 1</p>
        </div>

        <div class="report-panel">
          <p class="report-panel-title">GRADE SYSTEM</p>
          <table class="behavior-table">${gradeScale}</table>
        </div>

        <div class="report-panel">
          <p class="report-panel-title">SUMMARY</p>
          <div class="summary-tiles">
            <div><small>G. TOTAL</small><b>${totals?.total ?? '--'}</b></div>
            <div><small>AVERAGE</small><b>${totals?.average ? totals.average.toFixed(1) + '%' : '--'}</b></div>
          </div>
          <table class="behavior-table">
            <tr><td>Highest avg. in class</td><td>${stats.highestAvg !== null ? stats.highestAvg.toFixed(1) + '%' : '--'}</td></tr>
            <tr><td>Lowest avg. in class</td><td>${stats.lowestAvg !== null ? stats.lowestAvg.toFixed(1) + '%' : '--'}</td></tr>
          </table>
          <p class="report-panel-title" style="margin-top:10px;">ATTENDANCE</p>
          <table class="behavior-table">
            <tr><td>Days opened</td><td>${notes.days_opened ?? '--'}</td></tr>
            <tr><td>Days present</td><td>${notes.days_present ?? '--'}</td></tr>
            <tr><td>Days absent</td><td>${notes.days_absent ?? '--'}</td></tr>
          </table>
          ${token ? `<div class="report-verification-block"><div class="report-qr" id="qr-${student.id}"></div><div class="report-verification-code"><strong>Result verification ID</strong><span>${escapeHtml(token)}</span></div></div>` : ''}
        </div>
      </div>
      </div>

      <div class="report-remarks">
        <p><strong>Headteacher/Principal's remarks:</strong> ${notes.headteacher_remark ? escapeHtml(notes.headteacher_remark) : '_______________________________________________'}</p>
        <p><strong>Teacher's remark:</strong> ${notes.teacher_remark ? escapeHtml(notes.teacher_remark) : '_______________________________________________'}</p>
      </div>
      <div class="report-foot">
        ${signatureUrl ? `<div class="report-signature-url"><img src="${escapeAttribute(signatureUrl)}" alt="${signatoryLabel} signature"><div class="signature-line"></div><strong>${signatoryLabel}</strong></div>` : '<div></div>'}
        <div class="report-official-stamp"><img src="${escapeAttribute(schoolInfo.stamp_url || 'assets/sak-original-stamp.png')}" alt="Official school stamp"></div>
      </div>
      <div class="report-bar">Verified by QR code &middot; Scan to confirm this result is authentic</div>
    </div>
  `;
}

async function showReportCard(studentId) {
  const student = classStudents.find((s) => s.id === studentId);
  const container = document.getElementById('report-card-container');
  container.innerHTML = `<div class="panel"><div class="empty-state">Building report card...</div></div>`;

  const stats = computeClassStats();
  const token = await getOrCreateToken(studentId);
  const verifyUrl = token ? buildVerificationUrl(token) : null;

  container.innerHTML = `
    ${reportCardHtml(student, stats, token, verifyUrl)}
    <div class="panel-toolbar" style="margin-top:12px;">
      <button class="btn-outline" onclick="window.print()">Print this report card</button>
      ${verifyUrl ? `<button class="btn-outline" onclick="shareViaWhatsApp('${student.name.replace(/'/g, "\\'")}', '${verifyUrl}', '${student.guardian_phone || ''}', '${student.id}')">Share via WhatsApp</button>` : ''}
    </div>
  `;

  if (verifyUrl) renderVerificationQr(studentId, verifyUrl);
}

async function downloadWholeClass() {
  const container = document.getElementById('report-card-container');
  container.innerHTML = `<div class="panel"><div class="empty-state">Preparing all report cards...</div></div>`;

  const stats = computeClassStats();
  const cardsHtml = [];
  const tokens = {};

  for (const student of classStudents) {
    const token = await getOrCreateToken(student.id);
    tokens[student.id] = token;
    cardsHtml.push(reportCardHtml(student, stats, token, null));
  }

  container.innerHTML = `
    ${cardsHtml.join('')}
    <div class="panel-toolbar" style="margin-top:12px;">
      <button class="btn-outline" onclick="window.print()">Print / save all as PDF</button>
    </div>
  `;

  classStudents.forEach((student) => {
    const token = tokens[student.id];
    if (token && window.QRCode) {
      const verifyUrl = buildVerificationUrl(token);
      renderVerificationQr(student.id, verifyUrl);
    }
  });
  renderBulkShareQueue(tokens);
}

function buildVerificationUrl(token) {
  const basePath = window.location.pathname.replace(/[^/]*$/, '');
  const url = new URL(`${basePath}verify.html`, window.location.origin);
  url.searchParams.set('token', token);
  return url.toString();
}

function renderVerificationQr(studentId, verifyUrl) {
  const holder = document.getElementById(`qr-${studentId}`);
  if (!holder) return;
  holder.innerHTML = '';
  if (!window.QRCode) {
    holder.textContent = 'QR unavailable';
    return;
  }
  try {
    new QRCode(holder, { text: verifyUrl, width: 160, height: 160, correctLevel: QRCode.CorrectLevel.M });
  } catch (error) {
    holder.textContent = 'QR unavailable';
    console.error('Could not generate result verification QR:', error);
  }
}

function renderBulkShareQueue(tokens) {
  const target = document.getElementById('bulk-share-container');
  if (!target) return;
  const rows = classStudents.map((student) => {
    const token = tokens[student.id];
    const phone = String(student.guardian_phone || '').trim();
    const url = token ? buildVerificationUrl(token) : '';
    const ready = Boolean(phone && url);
    return `<div class="queue-row"><span><strong>${escapeHtml(student.name)}</strong><br><small>${escapeHtml(student.admission_no || 'No admission number')} · ${phone ? escapeHtml(phone) : 'No parent phone'}${sentMarkHtml(student.id, true)}</small></span><span>${ready ? `<button class="btn-outline" onclick="shareViaWhatsApp('${escapeJsString(student.name)}','${escapeJsString(url)}','${escapeJsString(phone)}','${escapeJsString(student.id)}')">Open WhatsApp</button>` : `<span class="text-muted">${url ? 'Add parent phone' : 'QR/token unavailable'}</span>`}</span></div>`;
  }).join('');
  const readyCount = classStudents.filter(s => s.guardian_phone && tokens[s.id]).length;
  target.innerHTML = `<div class="panel"><h2 class="panel-title">Share results with parents</h2><p class="text-muted">${readyCount} of ${classStudents.length} parents have a phone number and a verification link. Open WhatsApp for each parent, review the message, then tap Send. This manual mode does not send messages silently.</p><div class="panel-toolbar"><button class="btn-primary" onclick="openNextWhatsAppShare()" ${readyCount ? '' : 'disabled'}>Start parent-sharing queue (${readyCount})</button></div><div id="bulk-share-rows">${rows}</div><p class="text-muted" style="margin-top:10px;">Automated one-click delivery can be enabled after an approved WhatsApp Business provider and secure server-side credentials are configured.</p></div>`;
  window._resultShareQueue = classStudents.filter(s => s.guardian_phone && tokens[s.id]).map(s => ({id:s.id, name:s.name, phone:s.guardian_phone, url:buildVerificationUrl(tokens[s.id])}));
  window._resultShareQueueIndex = 0;
}

const WA_ADMIN_COOLDOWN_SECONDS = 30; // wait between two parents in the queue (WhatsApp flags rapid bursts)

function sentMarkHtml(studentId, inline) {
  const log = (window._shareLogByStudent || {})[studentId];
  const text = log
    ? `&#10003; Sent ${escapeHtml(new Date(log.sent_at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }))} by ${escapeHtml(log.sent_by_name || 'the school')}`
    : '';
  return `<span class="sent-mark" id="sent-mark-${escapeHtml(studentId)}" style="${inline ? 'display:block;' : 'margin-left:8px;'}">${text}</span>`;
}

function openNextWhatsAppShare() {
  const queue = window._resultShareQueue || [];
  const index = window._resultShareQueueIndex || 0;
  if (index >= queue.length) { alert('You have reached the end of the parent-sharing queue.'); return; }
  const button = document.querySelector('#bulk-share-container .panel-toolbar button');
  if (window._waQueueWaiting) return;
  const item = queue[index];
  window._resultShareQueueIndex = index + 1;
  shareViaWhatsApp(item.name, item.url, item.phone, item.id);

  // Make the admin wait between parents instead of firing the whole class at once
  if (button) {
    window._waQueueWaiting = true;
    let left = WA_ADMIN_COOLDOWN_SECONDS;
    const label = index + 1 < queue.length ? `Next parent (${index + 2} of ${queue.length})` : 'Queue opened \u2014 finish in WhatsApp';
    button.disabled = true;
    const timer = setInterval(() => {
      left -= 1;
      if (left <= 0) {
        clearInterval(timer); window._waQueueWaiting = false;
        button.textContent = label; button.disabled = index + 1 >= queue.length;
      } else {
        button.textContent = `Wait ${left}s...`;
      }
    }, 1000);
    button.textContent = `Wait ${left}s...`;
  }
}

// "08012345678" / "+234 801 234 5678" / "2348012345678"  ->  "2348012345678"
function normalizeWhatsAppPhone(raw) {
  let d = String(raw || '').replace(/[^0-9]/g, '');
  if (!d) return '';
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) d = '234' + d.slice(1);
  else if (d.length === 10 && /^[789]/.test(d)) d = '234' + d;
  return d;
}

function shareViaWhatsApp(studentName, verifyUrl, guardianPhone, studentId) {
  const school = (schoolInfo && schoolInfo.name) ? ` from ${schoolInfo.name}` : '';
  const term = activeSession ? ` ${activeSession.term} (${activeSession.year_label})` : '';
  const message = `Hello! This is a message${school}. ${studentName}'s${term} result is ready. You can view and verify it here: ${verifyUrl}`;
  const encodedMessage = encodeURIComponent(message);

  // If we have a guardian phone number, target them directly.
  // Otherwise, open a generic WhatsApp share (pick any contact/group).
  const digitsOnly = normalizeWhatsAppPhone(guardianPhone);
  const url = digitsOnly
    ? `https://wa.me/${digitsOnly}?text=${encodedMessage}`
    : `https://wa.me/?text=${encodedMessage}`;

  window.open(url, '_blank');
  if (studentId) recordAdminWhatsAppShare(studentId);
}

// Remember who has been sent a result so teachers/admin never message a parent twice by accident.
async function recordAdminWhatsAppShare(studentId) {
  try {
    const real = classStudents.find((s) => String(s.id) === String(studentId));
    if (!real) return;
    const { data, error } = await supabaseClient.rpc('form_master_log_result_share', { p_student_id: real.id });
    if (error) return; // feature not switched on yet, or not allowed: sharing itself already worked
    (window._shareLogByStudent = window._shareLogByStudent || {})[real.id] = { sent_by_name: 'Admin', sent_at: data || new Date().toISOString() };
    document.querySelectorAll(`[id="sent-mark-${studentId}"]`).forEach((el) => {
      el.innerHTML = `&#10003; Sent ${new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} by Admin`;
    });
  } catch (e) { /* ignore */ }
}

loadResultTemplatePage();


function escapeHtml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function escapeJsString(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/[\r\n]/g, ' ');
}

function escapeAttribute(value) {
  return String(value || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, '&#39;');
}
