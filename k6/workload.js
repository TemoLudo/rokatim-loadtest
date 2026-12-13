// RokaTim workload profiles (k6). STAGING ONLY.
// PROFILE = R1 (realistic mix, default) | practice | lesson | exam | browse | S1 (the heavier audit journey, kept as the stress profile)
// SAVE_S  = seconds between lesson progress saves: 10 (app as released) or 30 (work-branch app, "rem5")
// Assumptions (think times) are stated next to each profile and repeated in the test report.
import { check, sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';
import { rpc, fn, ensureSession, setRole, stagesFromEnv, perCallThresholds, OFFSET, USERS } from './lib.js';

const PROFILE = __ENV.PROFILE || 'R1';
const SAVE_S = parseInt(__ENV.SAVE_S || '10');
const THINK = parseFloat(__ENV.THINK || '6');           // S1 only
const lost = new Counter('answers_lost');
const fellBack = { lesson: new Counter('fallback_lesson_to_practice'), exam: new Counter('fallback_exam_to_practice') };   // no academy package / exam quota used up
const tRound = new Trend('round_ms', true);
const who = { practice: new Counter('users_practice'), lesson: new Counter('users_lesson'), exam: new Counter('users_exam'), browse: new Counter('users_browse') };

// question kinds answered with typed text; any other question without stored options (a figure question) is answered with a letter, as the app does
const SKILL_KINDS = ['reorder', 'wordpos', 'listening', 'dictation', 'summary'];
export const options = {
  noConnectionReuse: __ENV.NOREUSE === '1',   // diagnostic only: every request opens a new connection, so few connections stay open at once
  stages: stagesFromEnv('30s:10,60s:10'),
  thresholds: {
    'http_req_failed{kind:api}': ['rate<0.005'],
    'http_req_duration{kind:api}': ['p(95)<500', 'p(99)<1500', { threshold: 'p(95)<5000', abortOnFail: true, delayAbortEval: '120s' }],
    http_5xx: [{ threshold: 'rate<0.005', abortOnFail: false }, { threshold: 'rate<0.05', abortOnFail: true, delayAbortEval: '45s' }],
    answers_lost: ['count==0'],
    ...perCallThresholds(),
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const me = () => (OFFSET + __VU - 1) % USERS;
let lastBeat = 0, opened = false, role = null, exam = null, screen = 0;
function beat() {   // the app sends one heartbeat a minute while it is open
  if (Date.now() - lastBeat >= 60000) { lastBeat = Date.now(); check(rpc('heartbeat'), { 'heartbeat 200': (r) => r.status === 200 }); }
}
function wait(seconds) {   // waits in short slices so heartbeats and token refreshes keep their own rhythm
  const end = Date.now() + seconds * 1000 * (0.7 + Math.random() * 0.6);
  while (Date.now() < end) { sleep(Math.min(5, Math.max(0.2, (end - Date.now()) / 1000))); if (!ensureSession(me())) return false; beat(); }
  return true;
}
function openApp() {   // what the home screen loads when the app starts
  rpc('my_packages'); rpc('my_notifications'); rpc('my_category_counts'); opened = true;
}

// Practice: a batch of 5 questions, one answer about every 40 s. About 3.4 requests a minute including heartbeats.
function practice() {
  const q = rpc('get_category_questions', { p_category: null, p_limit: 5 });
  const rows = q.status === 200 ? q.json() : [];
  const a = rpc('start_attempt', { p_mode: 'practice', p_section: null });
  const attempt = a.status === 200 ? a.json() : null;
  let sent = 0;
  for (const row of rows.slice(0, 5)) {
    if (!wait(40)) return;
    const c = rpc('check_answer', { p_question_id: row.id, p_choice: 'A', p_attempt_id: attempt });
    if (c.status === 200 && c.json().length) sent++;
  }
  if (attempt) {
    const f = rpc('finish_attempt', { p_attempt_id: attempt });
    if (f.status === 200 && f.json().length && f.json()[0].total < sent) lost.add(sent - f.json()[0].total);
  }
  if (!rows.length) wait(20);
}

// Lesson: opens the lesson list, asks the server for a lesson link, then saves progress every SAVE_S seconds while "watching"
// (video bytes are not downloaded: they come from object storage, not from this server). One lesson = its real length, capped at 3 minutes.
function lesson() {
  const l = rpc('academy_videos');
  const rows = l.status === 200 ? l.json() : [];
  if (!rows.length || rows[0].locked) { fellBack.lesson.add(1); role = 'practice'; return; }
  const v = rows[(me() * 7 + __ITER) % rows.length];
  const t = fn('video-link', { video_id: v.id });
  if (t.status !== 200) { wait(15); return; }   // e.g. daily view limit for that lesson: the next round picks another lesson
  const length = Math.min(v.duration_s || 120, 180);
  for (let pos = SAVE_S; pos <= length; pos += SAVE_S) {
    if (!wait(SAVE_S / 1.0)) return;
    rpc('academy_progress_save', { p_video_id: v.id, p_position: pos });
  }
}

// Exam: one timed mock exam, one answer about every 45 s; finishes when the questions run out. About 2.3 requests a minute.
function examRound() {
  if (!exam) {
    const s = rpc('start_timed_exam', { p_mode: 'mock' });
    const rows = s.status === 200 ? s.json() : [];
    if (!rows.length) { fellBack.exam.add(1); role = 'practice'; return; }   // exam quota used up for this test account
    // answer with a letter the question really has (the server refuses any other choice)
    exam = { id: rows[0].attempt_id, end: Date.parse(rows[0].deadline) || 0, i: 0, qs: rows.map((r) => ({ id: r.id, choice: r.options && !Array.isArray(r.options) ? Object.keys(r.options)[0] : (SKILL_KINDS.includes(r.kind) ? 'test answer' : 'A') })) };   // questions without options take typed text
  }
  if (exam.end && Date.now() > exam.end - 5000) { exam = null; return; }   // a resumed exam has reached its deadline: stop answering; the next start opens a new one
  for (let n = 0; n < 4 && exam.i < exam.qs.length; n++) {
    if (!wait(45)) return;
    const q = exam.qs[exam.i++];
    rpc('submit_exam_answer', { p_attempt_id: exam.id, p_question_id: q.id, p_choice: q.choice });
  }
  if (exam.i >= exam.qs.length) { rpc('finish_timed_exam', { p_attempt_id: exam.id }); exam = null; }
}

// Browse: a new screen about every 30 s, in turn: home, academy, interview list (one page of 50), glossary. About 5 requests a minute.
function browse() {
  const s = screen++ % 4;
  if (s === 0) { rpc('my_packages'); rpc('my_notifications'); rpc('my_category_counts'); }
  else if (s === 1) { rpc('academy_videos'); rpc('academy_exam_status'); }
  else if (s === 2) { rpc('get_interview_questions', { p_category: null, p_limit: 50, p_offset: 50 * (__ITER % 4) }); }
  else { rpc('glossary_summary'); rpc('glossary_terms_list', { p_category: null, p_search: null, p_limit: 50, p_offset: 0 }); }
  wait(30);
}

// S1: the audit journey, unchanged in content (heavier than a real student; kept for comparison with the earlier runs).
function stress() {
  rpc('heartbeat'); rpc('my_packages'); rpc('my_notifications'); rpc('my_category_counts');
  sleep(2 * THINK * (0.7 + Math.random() * 0.6));
  rpc('academy_videos'); rpc('academy_exam_status'); rpc('academy_progress_save', { p_video_id: 'academy/1.1', p_position: 10 + (__ITER % 100) });
  sleep(2 * THINK * (0.7 + Math.random() * 0.6));
  if (__ITER % 8 === 0) rpc('get_interview_questions', { p_category: null });
  rpc('glossary_summary');
  sleep(2 * THINK * (0.7 + Math.random() * 0.6));
  const q = rpc('get_category_questions', { p_category: null, p_limit: 5 });
  const rows = q.status === 200 ? q.json() : [];
  const a = rpc('start_attempt', { p_mode: 'practice', p_section: null });
  const attempt = a.status === 200 ? a.json() : null;
  let sent = 0;
  for (const row of rows.slice(0, 5)) {
    const c = rpc('check_answer', { p_question_id: row.id, p_choice: 'A', p_attempt_id: attempt });
    if (c.status === 200 && c.json().length) sent++;
    sleep(1 * THINK * (0.7 + Math.random() * 0.6));
  }
  if (attempt) {
    const f = rpc('finish_attempt', { p_attempt_id: attempt });
    if (f.status === 200 && f.json().length && f.json()[0].total < sent) lost.add(sent - f.json()[0].total);
  }
  sleep(3 * THINK * (0.7 + Math.random() * 0.6));
}

function roleFor(i) {   // R1: 55% practice, 25% lesson, 10% exam, 10% browse, fixed per account so every run has the same mix
  if (PROFILE !== 'R1') return PROFILE;
  const r = (i * 37) % 100;
  return r < 55 ? 'practice' : r < 80 ? 'lesson' : r < 90 ? 'exam' : 'browse';
}

export default function () {
  if (!ensureSession(me())) { sleep(20); return; }
  const t0 = Date.now();
  if (PROFILE === 'S1') { setRole('stress'); stress(); tRound.add(Date.now() - t0); return; }
  if (!role) { role = roleFor(me()); who[role].add(1); }
  setRole(role);
  if (!opened) { beat(); openApp(); }
  beat();
  if (role === 'practice') practice(); else if (role === 'lesson') lesson(); else if (role === 'exam') examRound(); else browse();
  tRound.add(Date.now() - t0);
}
