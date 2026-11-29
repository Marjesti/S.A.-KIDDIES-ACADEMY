let currentSchoolId = null;
let activeSessionId = null;
let allStudents = [];
let allClasses = [];

// RESULT VISIBILITY RULE FOR COMMENTS
// Averages and positions shown to staff while writing comments count results
// that are APPROVED or PUBLISHED. Pending results are not counted yet.
// (The printed report card and parent pages still use PUBLISHED results only.)
const COUNTED_STATUSES = ['approved', 'published'];

function esc(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));
}

// Loads every result for the given students in the active session.
// Pages through the data because Supabase returns at most 1000 rows per request.
async function fetchResultsForStudents(studentIds) {
  if (!studentIds.length) return [];
  const rows = [];
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabaseClient.from('results')
      .select('student_id, total_score, status')
      .eq('school_id', currentSchoolId).eq('session_id', activeSessionId)
      .in('student_id', studentIds)
      .order('id', { ascending: true })
      .range(from, from + PAGE - 1);
    if (error || !data) break;
    rows.push(...data);
    if (data.length < PAGE) break;
  }
  return rows;
}

// Average + class position per student, from approved/published results only.
function computeAveragesAndRanks(results) {
  const scores = {};
  let pending = 0;
  results.forEach((r) => {
    const status = String(r.status || '').trim().toLowerCase();
    if (!COUNTED_STATUSES.includes(status)) { pending += 1; return; }
    if (r.total_score === null || r.total_score === undefined) return;
    (scores[r.student_id] = scores[r.student_id] || []).push(Number(r.total_score));
  });
  const totals = Object.entries(scores).map(([id, list]) => ({
    id: Number(id), average: list.reduce((a, b) => a + b, 0) / list.length, count: list.length,
  })).sort((a, b) => b.average - a.average);
  const averageById = {}, ranks = {}, countById = {};
  let rank = 0, prevAvg = null, seen = 0;
  totals.forEach((t) => {
    seen++;
    if (t.average !== prevAvg) { rank = seen; prevAvg = t.average; }
    ranks[t.id] = rank; averageById[t.id] = t.average; countById[t.id] = t.count;
  });
  return { averageById, ranks, countById, ranked: totals.length, pending };
}

async function loadAcademicsPage() {
  const { profile } = await requireSession();
  renderShell({ active: 'academics', profile });
  currentSchoolId = profile.school_id;
  await refreshAcademicsView();
}

async function refreshAcademicsView() {
  const [{ data: sessions }, { data: students }, { data: classes }] = await Promise.all([
    supabaseClient.from('academic_sessions').select('id, year_label, term, is_active, start_date, end_date')
      .eq('school_id', currentSchoolId).order('created_at', { ascending: false }),
    supabaseClient.from('students').select('id, name, classes ( id, name )').eq('school_id', currentSchoolId).order('name'),
    supabaseClient.from('classes').select('id, name').eq('school_id', currentSchoolId).order('name'),
  ]);

  allStudents = students || [];
  allClasses = classes || [];
  const active = (sessions || []).find((s) => s.is_active);
  activeSessionId = active ? active.id : null;

  renderAcademicsBody(sessions || []);
}

function renderAcademicsBody(sessions) {
  const sessionRows = sessions.length ? sessions.map((s) => `
    <tr>
      <td>${s.year_label}</td>
      <td>${s.term}</td>
      <td class="text-muted">${s.start_date || '&mdash;'} &rarr; ${s.end_date || '&mdash;'}</td>
      <td>${s.is_active
        ? '<span style="color:#3A7D44; font-weight:600;">Active</span>'
        : '<span class="text-muted">Inactive</span>'}</td>
      <td>
        ${s.is_active
          ? ''
          : `<button class="icon-btn" style="color: var(--navy); margin-right:14px;" onclick="setActiveSession(${s.id})">Set active</button>`}
        <button class="icon-btn" onclick="deleteSession(${s.id})">Remove</button>
      </td>
    </tr>
  `).join('') : `<tr><td colspan="5"><div class="empty-state">No academic sessions yet. Add one below.</div></td></tr>`;

  document.getElementById('page-body').innerHTML = `
    <p class="page-date">Terms</p>
    <h1 class="page-title">Academics</h1>
    <p class="page-subtitle">Manage your school's academic sessions and terms. Subjects have their own page now.</p>

    <div class="panel">
      <div class="panel-toolbar">
        <button class="btn-gold" onclick="toggleForm('session-form')">+ Add session</button>
      </div>
      <div id="session-form" class="form-panel">
        <div class="form-grid">
          <div class="field">
            <label for="session-year">Year (e.g. 2025/2026)</label>
            <input type="text" id="session-year" placeholder="2025/2026">
          </div>
          <div class="field">
            <label for="session-term">Term</label>
            <select id="session-term">
              <option>First Term</option>
              <option>Second Term</option>
              <option>Third Term</option>
            </select>
          </div>
          <div class="field">
            <label for="session-start">Start date</label>
            <input type="date" id="session-start">
          </div>
          <div class="field">
            <label for="session-end">End date</label>
            <input type="date" id="session-end">
          </div>
        </div>
        <button class="btn-gold" onclick="submitNewSession()">Save session</button>
      </div>
      <div id="session-form-error" class="error-banner"></div>
      <div class="data-table-wrap"><table class="data-table">
        <thead><tr><th>Year</th><th>Term</th><th>Dates</th><th>Status</th><th></th></tr></thead>
        <tbody>${sessionRows}</tbody>
      </table></div>
    </div>

    <div class="panel">
      <p class="eyebrow">Report cards</p>
      <h3 class="panel-title">Attendance, behaviour &amp; remarks</h3>
      ${activeSessionId ? `
        <div class="field">
          <label for="notes-student-search">Search student</label>
          <input type="text" id="notes-student-search" placeholder="Type a name..." oninput="filterNotesStudentSearch()">
        </div>
        <div id="notes-student-results" style="max-height:200px; overflow-y:auto; margin-top:8px;"></div>
        <div id="notes-form-container"></div>
      ` : `<p class="text-muted" style="font-size:14px;">Set an active session above first.</p>`}
    </div>

    <div class="panel">
      <p class="eyebrow">Report cards</p>
      <h3 class="panel-title">Headteacher's Remarks</h3>
      ${activeSessionId ? `
        <p class="text-muted" style="font-size:13.5px; margin-bottom:12px;">Pick a class to see every student who still needs a remark, with their average and position for context.</p>
        <div class="field">
          <label for="ht-class-select">Class</label>
          <select id="ht-class-select" onchange="loadHeadteacherRemarksForClass()">
            <option value="">Select a class</option>
            ${allClasses.map((c) => `<option value="${c.id}">${c.name}</option>`).join('')}
          </select>
        </div>
        <div id="ht-remarks-container" style="margin-top:14px;"></div>
      ` : `<p class="text-muted" style="font-size:14px;">Set an active session above first.</p>`}
    </div>
  `;
}

function filterNotesStudentSearch() {
  const term = document.getElementById('notes-student-search').value.trim().toLowerCase();
  const resultsEl = document.getElementById('notes-student-results');
  if (!term) { resultsEl.innerHTML = ''; return; }

  const matches = allStudents.filter((s) => s.name.toLowerCase().includes(term)).slice(0, 8);
  resultsEl.innerHTML = matches.length ? matches.map((s) => `
    <div class="queue-row" style="cursor:pointer;" onclick="loadStudentNotesForm(${s.id})">
      <span>${esc(s.name)}</span>
      <span class="text-muted">${esc(s.classes?.name || 'Unassigned')}</span>
    </div>
  `).join('') : `<p class="text-muted" style="font-size:13.5px; padding:8px 0;">No matches.</p>`;
}

async function loadStudentNotesForm(studentId) {
  const student = allStudents.find((x) => x.id === studentId);
  const studentName = student?.name || 'Student';
  document.getElementById('notes-student-results').innerHTML = '';
  document.getElementById('notes-student-search').value = '';

  const { data: notes } = await supabaseClient
    .from('student_term_notes').select('*')
    .eq('student_id', studentId).eq('session_id', activeSessionId).maybeSingle();

  const n = notes || {};

  // Context for writing remarks: average + position from approved/published results
  let contextLine = '<span class="text-muted">This student has no class yet, so no average is available.</span>';
  const classId = student?.classes?.id;
  if (classId) {
    const classIds = allStudents.filter((x) => x.classes?.id === classId).map((x) => x.id);
    const stats = computeAveragesAndRanks(await fetchResultsForStudents(classIds));
    const avg = stats.averageById[studentId];
    contextLine = avg === undefined
      ? '<span class="text-muted">No approved or published results for this student yet.</span>'
      : `<strong>Average: ${avg.toFixed(1)}%</strong> &middot; <strong>Position: ${ordinal(stats.ranks[studentId])}</strong> of ${stats.ranked} <span class="text-muted">(${stats.countById[studentId]} approved/published subject${stats.countById[studentId] === 1 ? '' : 's'}${stats.pending ? '; ' + stats.pending + ' pending result' + (stats.pending === 1 ? '' : 's') + ' in the class not counted yet' : ''})</span>`;
  }
  const ratingOptions = (current) => [1, 2, 3, 4, 5].map((v) =>
    `<option value="${v}" ${current === v ? 'selected' : ''}>${v}</option>`).join('');

  document.getElementById('notes-form-container').innerHTML = `
    <div class="form-panel open" style="margin-top:14px;">
      <p style="font-weight:600; margin-bottom:4px;">${esc(studentName)}</p>
      <p style="font-size:13.5px; margin-bottom:10px;">${contextLine}</p>
      <div class="form-grid">
        <div class="field"><label>Days school opened</label><input type="number" id="notes-days-opened" value="${n.days_opened ?? ''}"></div>
        <div class="field"><label>Days present</label><input type="number" id="notes-days-present" value="${n.days_present ?? ''}"></div>
        <div class="field"><label>Days absent</label><input type="number" id="notes-days-absent" value="${n.days_absent ?? ''}"></div>
        <div class="field"><label>Next term begins</label><input type="date" id="notes-next-term" value="${n.next_term_date || ''}"></div>
      </div>
      <div class="form-grid">
        <div class="field"><label>Punctuality</label><select id="notes-punctuality"><option value="">--</option>${ratingOptions(n.punctuality)}</select></div>
        <div class="field"><label>Attendance</label><select id="notes-attendance"><option value="">--</option>${ratingOptions(n.attendance_rating)}</select></div>
        <div class="field"><label>Neatness</label><select id="notes-neatness"><option value="">--</option>${ratingOptions(n.neatness)}</select></div>
        <div class="field"><label>Handwriting</label><select id="notes-handwriting"><option value="">--</option>${ratingOptions(n.handwriting)}</select></div>
        <div class="field"><label>Politeness</label><select id="notes-politeness"><option value="">--</option>${ratingOptions(n.politeness)}</select></div>
        <div class="field"><label>Initiative</label><select id="notes-initiative"><option value="">--</option>${ratingOptions(n.initiative)}</select></div>
        <div class="field"><label>Attitude to school</label><select id="notes-attitude"><option value="">--</option>${ratingOptions(n.attitude_to_school)}</select></div>
      </div>
      <div class="field"><label>Headteacher/Principal's remarks</label><input type="text" id="notes-headteacher-remark" value="${esc(n.headteacher_remark || '')}" data-original="${esc(n.headteacher_remark || '')}"></div>
      <div class="field"><label>Teacher's remark</label><input type="text" id="notes-teacher-remark" value="${esc(n.teacher_remark || '')}" data-original="${esc(n.teacher_remark || '')}"></div>
      <button class="btn-gold" onclick="saveStudentNotes(${studentId})">Save</button>
      <div id="notes-error" class="error-banner"></div>
      <div id="notes-success" class="error-banner" style="background:#E8F3EA; color:#3A7D44;"></div>
    </div>
  `;
}

async function saveStudentNotes(studentId) {
  const val = (id) => document.getElementById(id).value;
  const numOrNull = (v) => v === '' ? null : Number(v);

  const payload = {
    school_id: currentSchoolId,
    student_id: studentId,
    session_id: activeSessionId,
    days_opened: numOrNull(val('notes-days-opened')),
    days_present: numOrNull(val('notes-days-present')),
    days_absent: numOrNull(val('notes-days-absent')),
    next_term_date: val('notes-next-term') || null,
    punctuality: numOrNull(val('notes-punctuality')),
    attendance_rating: numOrNull(val('notes-attendance')),
    neatness: numOrNull(val('notes-neatness')),
    handwriting: numOrNull(val('notes-handwriting')),
    politeness: numOrNull(val('notes-politeness')),
    initiative: numOrNull(val('notes-initiative')),
    attitude_to_school: numOrNull(val('notes-attitude')),
  };

  // Only send a remark if THIS user changed it. Otherwise a form that was opened
  // before someone else wrote a remark would overwrite (or blank) their work.
  const ht = document.getElementById('notes-headteacher-remark');
  const tr = document.getElementById('notes-teacher-remark');
  if (ht.value.trim() !== (ht.dataset.original || '').trim()) payload.headteacher_remark = ht.value.trim() || null;
  if (tr.value.trim() !== (tr.dataset.original || '').trim()) payload.teacher_remark = tr.value.trim() || null;

  const { error } = await supabaseClient
    .from('student_term_notes')
    .upsert(payload, { onConflict: 'student_id,session_id' });

  const errEl = document.getElementById('notes-error');
  const okEl = document.getElementById('notes-success');
  errEl.classList.remove('visible'); okEl.classList.remove('visible');

  if (error) { errEl.textContent = error.message; errEl.classList.add('visible'); return; }
  ht.dataset.original = ht.value; tr.dataset.original = tr.value;
  okEl.textContent = 'Saved.'; okEl.classList.add('visible');
  showSuccessToast('Notes saved');
}

function toggleForm(id) {
  document.getElementById(id).classList.toggle('open');
}

function showSessionError(message) {
  const el = document.getElementById('session-form-error');
  el.textContent = message;
  el.classList.add('visible');
}

async function submitNewSession() {
  const yearLabel = document.getElementById('session-year').value.trim();
  const term = document.getElementById('session-term').value;
  const startDate = document.getElementById('session-start').value || null;
  const endDate = document.getElementById('session-end').value || null;
  if (!yearLabel) { showSessionError('Year is required, e.g. 2025/2026.'); return; }

  const { error } = await supabaseClient.from('academic_sessions').insert({
    school_id: currentSchoolId, year_label: yearLabel, term, is_active: false,
    start_date: startDate, end_date: endDate,
  });
  if (error) { showSessionError(error.message); return; }

  document.getElementById('session-form').classList.remove('open');
  await refreshAcademicsView();
  showSuccessToast('Session added');
}

async function setActiveSession(id) {
  const { error: clearError } = await supabaseClient
    .from('academic_sessions').update({ is_active: false }).eq('school_id', currentSchoolId);
  if (clearError) { showSessionError(clearError.message); return; }

  const { error } = await supabaseClient.from('academic_sessions').update({ is_active: true }).eq('id', id);
  if (error) { showSessionError(error.message); return; }

  await refreshAcademicsView();
  showSuccessToast('Active session updated');
}

async function deleteSession(id) {
  if (!confirm('Are you sure you want to remove this academic session? This cannot be undone.')) return;
  const { error } = await supabaseClient.from('academic_sessions').delete().eq('id', id);
  if (error) { showSessionError(error.message); return; }
  await refreshAcademicsView();
  showSuccessToast('Session removed');
}

function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

let htRemarksData = { students: [], showCompleted: false };

async function loadHeadteacherRemarksForClass() {
  const classId = document.getElementById('ht-class-select').value;
  const container = document.getElementById('ht-remarks-container');
  if (!classId) { container.innerHTML = ''; return; }

  container.innerHTML = `<div class="empty-state">Loading class...</div>`;

  const { data: students } = await supabaseClient.from('students').select('id, name').eq('class_id', classId).order('name');
  const classStudents = students || [];
  const studentIdList = classStudents.map((x) => x.id);

  const [classResults, { data: notes }] = await Promise.all([
    fetchResultsForStudents(studentIdList),
    studentIdList.length
      ? supabaseClient.from('student_term_notes').select('student_id, headteacher_remark')
          .eq('school_id', currentSchoolId).eq('session_id', activeSessionId).in('student_id', studentIdList)
      : Promise.resolve({ data: [] }),
  ]);

  // Average and position use APPROVED + PUBLISHED results (pending are not counted)
  const { averageById, ranks, pending } = computeAveragesAndRanks(classResults);

  const remarkById = {};
  (notes || []).forEach((n) => { remarkById[n.student_id] = n.headteacher_remark; });

  htRemarksData = {
    classId,
    students: classStudents.map((s) => ({
      id: s.id,
      name: s.name,
      average: averageById[s.id] ?? null,
      position: ranks[s.id] ?? null,
      remark: remarkById[s.id] || null,
    })),
    showCompleted: false,
    pending,
  };

  renderHeadteacherRemarksList();
}

function renderHeadteacherRemarksList() {
  const { students, showCompleted, pending } = htRemarksData;
  const remaining = students.filter((s) => !s.remark);
  const completed = students.filter((s) => s.remark);

  const remainingRows = remaining.length ? remaining.map((s) => `
    <div class="panel" style="margin-bottom:10px;">
      <div style="display:flex; justify-content:space-between; align-items:baseline; flex-wrap:wrap; gap:4px 12px; margin-bottom:8px;">
        <strong>${esc(s.name)}</strong>
        <span class="text-muted" style="font-size:13px;">
          ${s.average !== null ? 'Average: ' + s.average.toFixed(1) + '%' : 'No approved results yet'}
          ${s.position !== null ? ' &middot; Position: ' + ordinal(s.position) : ''}
        </span>
      </div>
      <textarea id="ht-remark-${s.id}" rows="2" style="width:100%; padding:10px; border-radius:var(--radius-sm); border:1px solid var(--border-soft); font-family:inherit; font-size:14px;" placeholder="Write a remark for ${esc(s.name)}..."></textarea>
      <button class="btn-gold" style="margin-top:8px;" onclick="saveHeadteacherRemark(${s.id})">Save comment</button>
    </div>
  `).join('') : `<div class="empty-state">Every student in this class has a remark. Nice work.</div>`;

  const completedRows = completed.map((s) => `
    <div class="queue-row">
      <span>${esc(s.name)}</span>
      <span class="text-muted" style="max-width:60%; text-align:right;">${esc(s.remark)}</span>
    </div>
  `).join('');

  document.getElementById('ht-remarks-container').innerHTML = `
    <p style="font-weight:600; font-size:14px; margin-bottom:4px;">${remaining.length} of ${students.length} remaining</p>
    <p class="text-muted" style="font-size:12.5px; margin-bottom:10px;">Averages and positions use approved and published results.${pending ? ` ${pending} pending result${pending === 1 ? '' : 's'} in this class not counted yet.` : ''}</p>
    ${remainingRows}
    ${completed.length ? `
      <div class="panel" style="margin-top:14px;">
        <a href="#" style="font-size:13.5px; font-weight:600; color:var(--navy);" onclick="event.preventDefault(); htRemarksData.showCompleted = !htRemarksData.showCompleted; renderHeadteacherRemarksList();">
          ${showCompleted ? 'Hide' : 'Show'} ${completed.length} already commented on
        </a>
        ${showCompleted ? `<div style="margin-top:10px;">${completedRows}</div>` : ''}
      </div>
    ` : ''}
  `;
}

async function saveHeadteacherRemark(studentId) {
  const remark = document.getElementById(`ht-remark-${studentId}`).value.trim();
  if (!remark) return;

  const { data: existing } = await supabaseClient
    .from('student_term_notes').select('id')
    .eq('student_id', studentId).eq('session_id', activeSessionId).maybeSingle();

  let error;
  if (existing) {
    ({ error } = await supabaseClient.from('student_term_notes').update({ headteacher_remark: remark }).eq('id', existing.id));
  } else {
    ({ error } = await supabaseClient.from('student_term_notes').insert({
      school_id: currentSchoolId, student_id: studentId, session_id: activeSessionId, headteacher_remark: remark,
    }));
  }

  if (error) { alert('Could not save: ' + error.message); return; }

  const s = htRemarksData.students.find((x) => x.id === studentId);
  if (s) s.remark = remark;
  renderHeadteacherRemarksList();
  showSuccessToast('Remark saved');
}

loadAcademicsPage();
