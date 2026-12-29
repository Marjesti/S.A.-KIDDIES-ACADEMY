// =====================================================================
// Form master: send my class's results to parents on WhatsApp (v40)
// Loaded BEFORE teacher-dashboard.js; only uses its globals at call time
// (teacherRecord, activeSession, myStudents, currentUserId, supabaseClient, teacherEsc).
//
// Safety rules built in (WhatsApp flags bursts of identical messages):
//   - one parent at a time, the teacher reviews the message and presses Send in WhatsApp
//   - a wait of WA_COOLDOWN_SECONDS between parents
//   - at most WA_DAILY_CAP parents per teacher per day (the database also stops at 60 per 24h)
//   - every send is recorded, so nobody is messaged twice by accident
// =====================================================================

const WA_DAILY_CAP = 30;         // change these two numbers if the school wants stricter or looser limits
const WA_COOLDOWN_SECONDS = 30;

let waShare = { loaded: false, loading: false, setupNeeded: false, error: '', students: [], statusById: {}, tokens: {}, logs: {}, tick: null };

function waLastOpenKey() { return `srms_wa_last_open_${typeof currentUserId !== 'undefined' ? currentUserId : ''}`; }
function waGetLastOpen() { try { return Number(localStorage.getItem(waLastOpenKey())) || 0; } catch (e) { return 0; } }
function waSetLastOpen(ms) { try { localStorage.setItem(waLastOpenKey(), String(ms)); } catch (e) { /* private mode: cooldown only lasts for this page */ waShare._mem = ms; } }
function waCooldownLeft() {
  const last = Math.max(waGetLastOpen(), waShare._mem || 0);
  return Math.max(0, Math.ceil((last + WA_COOLDOWN_SECONDS * 1000 - Date.now()) / 1000));
}

// "08012345678" / "+234 801 234 5678" / "2348012345678"  ->  "2348012345678"
function waNormalizePhone(raw) {
  let d = String(raw || '').replace(/[^0-9]/g, '');
  if (!d) return '';
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) d = '234' + d.slice(1);
  else if (d.length === 10 && /^[789]/.test(d)) d = '234' + d;
  return d.length >= 11 && d.length <= 15 ? d : '';
}

function waStartOfToday() { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); }
function waSentTodayByMe() { return waShare.todayCount || 0; }

function renderFormMasterSharePanel() {
  // Fill the list after this HTML is on the page
  setTimeout(initFormMasterShare, 0);
  const cls = teacherRecord?.classes?.name || 'your class';
  return `
    <div class="panel teacher-dashboard-section" id="teacher-share-results" style="display:none;">
      <p class="eyebrow">Parents &middot; ${teacherEsc(cls)}</p>
      <h3 class="panel-title">Send results to parents</h3>
      <p class="text-muted" style="font-size:13.5px;">Open WhatsApp for one parent at a time, check the message, then press Send in WhatsApp yourself. Nothing is sent automatically.</p>
      <div class="wa-tips">
        <strong>To keep your WhatsApp safe</strong>
        <ul>
          <li>Go slowly. This page makes you wait ${WA_COOLDOWN_SECONDS} seconds between parents and stops at ${WA_DAILY_CAP} a day.</li>
          <li>Parents who have saved your number, or who have already messaged you, are the safest to send to.</li>
          <li>If WhatsApp shows a warning, stop for the day and do not resend.</li>
        </ul>
      </div>
      <div id="wa-share-body"><div class="empty-state">Loading your class...</div></div>
    </div>`;
}

async function initFormMasterShare() {
  if (!document.getElementById('wa-share-body')) return;
  // show what we already know straight away, then refresh
  if (waShare.loaded) renderFormMasterShareList();
  if (waShare.loading) return;
  waShare.loading = true;
  try { await loadFormMasterShareData(); } finally { waShare.loading = false; }
  renderFormMasterShareList();
  prefetchShareLinks();
}

async function loadFormMasterShareData() {
  waShare.error = ''; waShare.setupNeeded = false;
  if (!activeSession) { waShare.loaded = true; waShare.students = []; waShare.noSession = true; return; }
  waShare.noSession = false;
  const classId = teacherRecord.form_master_class_id;
  const students = myStudents.filter((s) => String(s.classes?.id) === String(classId));
  waShare.students = students;
  const ids = students.map((s) => s.id);
  if (!ids.length) { waShare.loaded = true; return; }

  // Results for these students (read in pages of 1000)
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabaseClient.from('results').select('id, student_id, status')
      .eq('session_id', activeSession.id).in('student_id', ids).order('id', { ascending: true }).range(from, from + 999);
    if (error) { waShare.error = error.message; waShare.loaded = true; return; }
    rows.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  const statusById = {};
  rows.forEach((r) => {
    const s = (statusById[r.student_id] = statusById[r.student_id] || { published: 0, other: 0 });
    if (String(r.status || '').trim().toLowerCase() === 'published') s.published += 1; else s.other += 1;
  });
  waShare.statusById = statusById;

  // Who has already been sent (the new table may not exist yet)
  const logRes = await supabaseClient.from('result_share_log')
    .select('student_id, sent_by, sent_by_name, sent_at')
    .eq('session_id', activeSession.id).in('student_id', ids).order('sent_at', { ascending: false });
  if (logRes.error) {
    const msg = String(logRes.error.message || '') + ' ' + String(logRes.error.code || '');
    if (/result_share_log|PGRST205|42P01/i.test(msg)) { waShare.setupNeeded = true; waShare.logs = {}; }
    else { waShare.error = logRes.error.message; }
  } else {
    const logs = {};
    (logRes.data || []).forEach((l) => { (logs[l.student_id] = logs[l.student_id] || []).push(l); });
    waShare.logs = logs;
  }
  // How many I have sent today across everything (for the daily limit)
  const todayRes = await supabaseClient.from('result_share_log').select('id')
    .eq('sent_by', currentUserId).gte('sent_at', new Date(waStartOfToday()).toISOString());
  waShare.todayCount = todayRes.error ? 0 : (todayRes.data || []).length;
  waShare.loaded = true;
}

// Fetch the verification links up front so the "Open WhatsApp" tap is instant
// (phones block pop-ups that are opened after waiting for the network).
async function prefetchShareLinks() {
  if (waShare.setupNeeded || waShare.error) return;
  const queue = waShare.students.filter((s) => {
    const st = waShare.statusById[s.id];
    return st && st.published > 0 && st.other === 0 && !waShare.tokens[s.id] && waShare.tokens[s.id] !== false;
  });
  let i = 0;
  const worker = async () => {
    while (i < queue.length) {
      const s = queue[i++];
      const { data, error } = await supabaseClient.rpc('form_master_get_result_link', { p_student_id: s.id });
      if (error) {
        const msg = String(error.message || '');
        if (/could not find the function|PGRST202|42883/i.test(msg)) { waShare.setupNeeded = true; renderFormMasterShareList(); return; }
        waShare.tokens[s.id] = false;
      } else {
        waShare.tokens[s.id] = data;
      }
      renderFormMasterShareList();
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}

function waVerifyUrl(token) {
  const basePath = window.location.pathname.replace(/[^/]*$/, '');
  const url = new URL(`${basePath}verify.html`, window.location.origin);
  url.searchParams.set('token', token);
  return url.toString();
}

function waMessage(student, url) {
  const school = (document.getElementById('school-name')?.textContent || '').trim();
  const teacher = teacherRecord?.name || 'your child\u2019s class teacher';
  const className = teacherRecord?.classes?.name || 'the class';
  const term = activeSession ? `${activeSession.term} (${activeSession.year_label})` : 'term';
  return `Hello! This is ${teacher}, class teacher of ${className}${school ? ' at ' + school : ''}. ${student.name}'s ${term} result is ready. You can view and verify it here: ${url}`;
}

function renderFormMasterShareList() {
  const host = document.getElementById('wa-share-body');
  if (!host) return;
  clearInterval(waShare.tick); waShare.tick = null;

  if (waShare.setupNeeded) {
    host.innerHTML = `<div class="empty-state">This feature has not been switched on for your school yet. Please ask the admin to run the <strong>v40 WhatsApp sharing update</strong> in Supabase.</div>`;
    return;
  }
  if (waShare.error) { host.innerHTML = `<div class="empty-state">Could not load your class: ${teacherEsc(waShare.error)}</div>`; return; }
  if (!waShare.loaded) { host.innerHTML = `<div class="empty-state">Loading your class...</div>`; return; }
  if (waShare.noSession) { host.innerHTML = `<div class="empty-state">There is no active academic session yet.</div>`; return; }
  if (!waShare.students.length) { host.innerHTML = `<div class="empty-state">There are no students in your class yet.</div>`; return; }

  const cooldown = waCooldownLeft();
  const sentToday = waSentTodayByMe();
  const capReached = sentToday >= WA_DAILY_CAP;
  const students = [...waShare.students].sort((a, b) => String(a.name).localeCompare(String(b.name), undefined, { numeric: true, sensitivity: 'base' }));

  const counts = { ready: 0, sent: 0 };
  const rows = students.map((s) => {
    const st = waShare.statusById[s.id] || { published: 0, other: 0 };
    const phone = waNormalizePhone(s.guardian_phone);
    const log = (waShare.logs[s.id] || [])[0];
    const mine = log && log.sent_by === currentUserId;
    const token = waShare.tokens[s.id];
    let state, action = '', note = '';

    if (!st.published) { state = 'wait'; note = 'Results not published yet'; }
    else if (st.other) { state = 'wait'; note = 'Some results are not published yet'; }
    else if (!String(s.guardian_phone || '').trim()) { state = 'wait'; note = 'No parent phone number'; }
    else if (!phone) { state = 'wait'; note = 'Check the phone number'; }
    else if (token === false) { state = 'wait'; note = 'Link unavailable'; }
    else if (!token) { state = 'prep'; note = 'Preparing link...'; }
    else { state = 'ready'; }

    if (log) counts.sent += 1; else if (state === 'ready') counts.ready += 1;

    if (state === 'ready') {
      const blocked = capReached || cooldown > 0;
      const label = log ? 'Send again' : 'Open WhatsApp';
      const why = capReached ? `Daily limit (${WA_DAILY_CAP}) reached` : (cooldown > 0 ? `Wait ${cooldown}s` : '');
      action = `<button class="${log ? 'btn-outline' : 'btn-primary'} wa-open-btn" data-student-id="${teacherEsc(s.id)}" ${blocked ? 'disabled' : ''}>${blocked ? teacherEsc(why) : label}</button>`;
    }
    const sentLine = log
      ? `<span class="wa-sent">&#10003; Sent ${teacherEsc(new Date(log.sent_at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))} &middot; ${mine ? 'by you' : 'by ' + teacherEsc(log.sent_by_name || 'the school')}</span>${mine ? ` <button class="wa-undo-btn" data-student-id="${teacherEsc(s.id)}" title="Use this if you closed WhatsApp without sending">Undo</button>` : ''}`
      : (note ? `<span class="text-muted">${teacherEsc(note)}</span>` : '');
    return `<div class="queue-row wa-row"><span><strong>${teacherEsc(s.name)}</strong><br><small>${sentLine}</small></span><span>${action}</span></div>`;
  }).join('');

  host.innerHTML = `
    <div class="wa-summary">
      <span><strong>${counts.sent}</strong> of ${students.length} parents sent</span>
      <span>Today: <strong>${sentToday}</strong> / ${WA_DAILY_CAP}</span>
      ${cooldown > 0 ? `<span class="wa-cooldown">Next parent in ${cooldown}s</span>` : ''}
    </div>
    ${rows}`;

  if (cooldown > 0) waShare.tick = setInterval(() => { if (waCooldownLeft() <= 0) { clearInterval(waShare.tick); } renderFormMasterShareList(); }, 1000);
}

// One click handler for the whole list
document.addEventListener('click', (event) => {
  const open = event.target.closest?.('.wa-open-btn');
  if (open) { openWhatsAppForStudent(open.dataset.studentId); return; }
  const undo = event.target.closest?.('.wa-undo-btn');
  if (undo) undoWhatsAppForStudent(undo.dataset.studentId);
});

function waFindStudent(idText) { return waShare.students.find((s) => String(s.id) === String(idText)); }

function openWhatsAppForStudent(idText) {
  const student = waFindStudent(idText);
  if (!student) return;
  if (waCooldownLeft() > 0 || waSentTodayByMe() >= WA_DAILY_CAP) { renderFormMasterShareList(); return; }
  const token = waShare.tokens[student.id];
  const phone = waNormalizePhone(student.guardian_phone);
  if (!token || !phone) return;
  if ((waShare.logs[student.id] || []).length && !window.confirm(`${student.name}'s parent was already sent this result. Send again?`)) return;

  // Open WhatsApp first (must happen directly in the tap), then record it
  const link = `https://wa.me/${phone}?text=${encodeURIComponent(waMessage(student, waVerifyUrl(token)))}`;
  window.open(link, '_blank');
  waSetLastOpen(Date.now());
  renderFormMasterShareList();
  recordWhatsAppSend(student);
}

async function recordWhatsAppSend(student) {
  const { error } = await supabaseClient.rpc('form_master_log_result_share', { p_student_id: student.id });
  if (error) {
    window.alert(`WhatsApp was opened, but this send could not be recorded: ${error.message}`);
    return;
  }
  await loadFormMasterShareData();
  renderFormMasterShareList();
}

async function undoWhatsAppForStudent(idText) {
  const student = waFindStudent(idText);
  if (!student) return;
  if (!window.confirm(`Remove the "sent" mark for ${student.name}? Do this only if you did not actually send the message.`)) return;
  const { error } = await supabaseClient.rpc('form_master_undo_result_share', { p_student_id: student.id });
  if (error) { window.alert(`Could not undo: ${error.message}`); return; }
  await loadFormMasterShareData();
  renderFormMasterShareList();
}
