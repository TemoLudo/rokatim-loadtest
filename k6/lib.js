// Shared helpers for the RokaTim load generators (k6). STAGING ONLY.
// Target address, public client key and the test-password rule come from repository secrets; nothing in this
// repository identifies the server. Test accounts are throw-away accounts that exist only on the Staging server.
import http from 'k6/http';
import { sleep } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';
import { sha256 } from 'k6/crypto';

export const BASE = (__ENV.STAGING_BASE_URL || '').replace(/\s/g, '').replace(/\/+$/, '');
export const ANON = (__ENV.STAGING_ANON_KEY || '').replace(/\s/g, '');
const PREFIX = (__ENV.LT_PW_PREFIX || '').replace(/\s/g, '');
if (!BASE || !ANON || !PREFIX) throw new Error('missing target settings (repository secrets)');

export const SEED = __ENV.SEED || 's1';
export const KIND = __ENV.ACCOUNTS || 'lt';              // lt = load accounts, ls = sign-in accounts (default password setting)
export const USERS = parseInt(__ENV.USERS || '2020');
export const OFFSET = parseInt(__ENV.OFFSET || '0') + parseInt(__ENV.BASE_OFFSET || '0');     // each generator uses its own slice of the test accounts
export const TIMEOUT = __ENV.TIMEOUT || '30s';

export const s5xx = new Rate('http_5xx');
export const c4xx = new Counter('http_4xx');
export const c429 = new Counter('http_429');
export const loginFail = new Counter('login_failed');
export const refreshes = new Counter('token_refreshes');
export const tSignin = new Trend('signin_ms', true);
export const tRefresh = new Trend('refresh_ms', true);
export const tFirst = new Trend('first_request_new_token_ms', true);   // first API request made with a new token
export const tSecond = new Trend('second_request_new_token_ms', true);

const perRole = Object.fromEntries(['practice', 'lesson', 'exam', 'browse', 'stress'].map((r) => [r, new Counter('requests_' + r)]));
let roleNow = null;
export function setRole(r) { roleNow = r; }   // lets the summary show requests per kind of user
let tok = null, refresh = null, exp = 0, sinceNewToken = 99;   // per virtual user
export function signedIn() { return !!tok; }
export function account(i) {
  return { email: `${KIND}-${i}-${SEED}@example.com`, password: sha256(`${PREFIX}-${KIND}-${i}-${SEED}`, 'hex').substring(0, 32), device: `${KIND}-${i}` };
}
function track(r) {
  if (roleNow && perRole[roleNow]) perRole[roleNow].add(1);
  s5xx.add(r.status >= 500 || r.status === 0);
  if (r.status >= 400 && r.status < 500) { c4xx.add(1); if (r.status === 429) c429.add(1); }
  if (sinceNewToken === 0) tFirst.add(r.timings.duration); else if (sinceNewToken === 1) tSecond.add(r.timings.duration);
  sinceNewToken++;
  return r;
}
export function rpc(fn, body) {
  return track(http.post(`${BASE}/rest/v1/rpc/${fn}`, JSON.stringify(body || {}),
    { headers: { apikey: ANON, Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, tags: { kind: 'api', name: fn }, timeout: TIMEOUT }));
}
export function fn(name, body) {   // edge function (lesson link)
  return track(http.post(`${BASE}/functions/v1/${name}`, JSON.stringify(body || {}),
    { headers: { apikey: ANON, Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, tags: { kind: 'api', name: 'fn_' + name }, timeout: TIMEOUT }));
}
export function auth(body, grant) {
  const r = http.post(`${BASE}/auth/v1/token?grant_type=${grant}`, JSON.stringify(body),
    { headers: { apikey: ANON, 'Content-Type': 'application/json' }, tags: { kind: 'auth', name: 'auth_' + grant }, timeout: TIMEOUT });
  (grant === 'password' ? tSignin : tRefresh).add(r.timings.duration);
  if (r.status === 200) {
    tok = r.json('access_token'); refresh = r.json('refresh_token'); exp = Date.now() + r.json('expires_in') * 800; sinceNewToken = 0;
    if (grant !== 'password') refreshes.add(1);
    return true;
  }
  if (r.status === 429) c429.add(1);
  return false;
}
// Signs in when needed, refreshes the token at 80% of its lifetime (as the app's client library does).
export function ensureSession(i) {
  if (tok && Date.now() < exp) return true;
  if (tok && refresh && auth({ refresh_token: refresh }, 'refresh_token')) return true;
  const a = account(i);
  for (let k = 0; k < 4; k++) {
    if (auth({ email: a.email, password: a.password }, 'password')) {
      rpc('claim_device', { p_device_id: a.device, p_platform: 'web', p_lat: null, p_lon: null });
      return true;
    }
    sleep(5 + Math.random() * 10);
  }
  loginFail.add(1); tok = null;
  return false;
}
export function jitter(seconds) { sleep(seconds * (0.7 + Math.random() * 0.6)); }
export function stagesFromEnv(def) {
  return (__ENV.STAGES || def).split(',').map((s) => ({ duration: s.split(':')[0], target: parseInt(s.split(':')[1]) }));
}
export const CALLS = ['heartbeat', 'my_packages', 'my_notifications', 'my_category_counts', 'academy_videos', 'academy_exam_status',
  'academy_progress_save', 'get_interview_questions', 'glossary_summary', 'glossary_terms_list', 'get_category_questions', 'start_attempt',
  'check_answer', 'finish_attempt', 'claim_device', 'start_timed_exam', 'submit_exam_answer', 'finish_timed_exam', 'fn_video-link',
  'auth_password', 'auth_refresh_token'];
export function perCallThresholds() {   // never fail; they only make k6 report latency and failures per call
  return Object.fromEntries(CALLS.flatMap((n) => [[`http_req_duration{name:${n}}`, ['max>=0']], [`http_req_failed{name:${n}}`, ['rate>=0']]]));
}
