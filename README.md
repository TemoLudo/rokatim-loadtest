# rokatim-loadtest

Load generators (k6) for the RokaTim Staging server. This repository holds test scripts only.

- No application code, no keys, no server address: the target and the public client key are repository secrets, and the workflow refuses to run unless the target is the Staging server.
- Test users are throw-away accounts that exist only on Staging.
- Results are not shown in the public log: each run prints an encrypted package that is archived in the private project repository.
- Scripts: `k6/workload.js` (profiles: practice, lesson, exam, browse; mix R1; stress profile S1), `k6/signin.js` (sign-in arrival-rate test), `k6/lib.js` (shared helpers).
- A run is started by a change to `steps/run.step`.

Do not point these scripts at any server you do not own.
