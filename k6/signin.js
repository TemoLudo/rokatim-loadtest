// Sign-in capacity test (k6). STAGING ONLY.
// New sign-ins arrive at a fixed rate that is held for HOLD seconds at each step of RATES (total sign-ins per second
// across all generators). Each arrival = one test account: password sign-in, device claim (first API request with the
// new token), one heartbeat (second request). No other load. Accounts are reused in turn when a slice runs out;
// the same account always uses the same device id, so its new session replaces its own old one.
import { check } from 'k6';
import exec from 'k6/execution';
import { Rate, Trend } from 'k6/metrics';
import http from 'k6/http';
import { BASE, ANON, account, OFFSET, s5xx, c429, TIMEOUT } from './lib.js';

const RATES = (__ENV.RATES || '1,2,3,4,5').split(',').map(Number);
const HOLD = parseInt(__ENV.HOLD || '180');
const RUNNERS = parseInt(__ENV.RUNNERS || '1');
const POOL = parseInt(__ENV.POOL || '125');
const ok = new Rate('signin_ok');
const tSign = new Trend('signin_ms', true), tFirst = new Trend('first_api_ms', true), tSecond = new Trend('second_api_ms', true);
const perStep = RATES.map((r) => ({ sign: new Trend(`signin_ms_at_${r}`, true), first: new Trend(`first_api_ms_at_${r}`, true), ok: new Rate(`signin_ok_at_${r}`) }));

export const options = {
  scenarios: {
    arrivals: {
      executor: 'ramping-arrival-rate', startRate: Math.round(RATES[0] * 60 / RUNNERS), timeUnit: '60s',
      preAllocatedVUs: 60, maxVUs: 400,
      stages: RATES.flatMap((r, i) => [{ target: Math.round(r * 60 / RUNNERS), duration: i === 0 ? '1s' : '10s' }, { target: Math.round(r * 60 / RUNNERS), duration: `${HOLD - (i === 0 ? 1 : 10)}s` }]),
    },
  },
  thresholds: {
    signin_ok: [{ threshold: 'rate>0.99', abortOnFail: false }, { threshold: 'rate>0.80', abortOnFail: true, delayAbortEval: '60s' }],
    http_5xx: [{ threshold: 'rate<0.05', abortOnFail: true, delayAbortEval: '45s' }],
    signin_ms: ['p(95)<2000'], first_api_ms: ['p(95)<1000'],
    ...Object.fromEntries(RATES.flatMap((r) => [[`signin_ms_at_${r}`, ['max>=0']], [`first_api_ms_at_${r}`, ['max>=0']], [`signin_ok_at_${r}`, ['rate>=0']]])),
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};
export default function () {
  const step = perStep[Math.min(RATES.length - 1, Math.floor(exec.instance.currentTestRunDuration / 1000 / HOLD))];
  const a = account(OFFSET + (exec.scenario.iterationInInstance % POOL));
  const r = http.post(`${BASE}/auth/v1/token?grant_type=password`, JSON.stringify({ email: a.email, password: a.password }),
    { headers: { apikey: ANON, 'Content-Type': 'application/json' }, tags: { kind: 'auth', name: 'auth_password' }, timeout: TIMEOUT });
  s5xx.add(r.status >= 500 || r.status === 0); if (r.status === 429) c429.add(1);
  const good = r.status === 200; ok.add(good); step.ok.add(good); tSign.add(r.timings.duration); step.sign.add(r.timings.duration);
  if (!good) return;
  const h = { apikey: ANON, Authorization: `Bearer ${r.json('access_token')}`, 'Content-Type': 'application/json' };
  const c = http.post(`${BASE}/rest/v1/rpc/claim_device`, JSON.stringify({ p_device_id: a.device, p_platform: 'web', p_lat: null, p_lon: null }), { headers: h, tags: { kind: 'api', name: 'claim_device' }, timeout: TIMEOUT });
  s5xx.add(c.status >= 500 || c.status === 0); tFirst.add(c.timings.duration); step.first.add(c.timings.duration);
  check(c, { 'device claimed': (x) => x.status === 200 && x.json('ok') === true });
  const b = http.post(`${BASE}/rest/v1/rpc/heartbeat`, '{}', { headers: h, tags: { kind: 'api', name: 'heartbeat' }, timeout: TIMEOUT });
  s5xx.add(b.status >= 500 || b.status === 0); tSecond.add(b.timings.duration);
}
