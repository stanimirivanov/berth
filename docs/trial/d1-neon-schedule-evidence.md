# Neon native D1 schedule proof

On 2026-11-30 the owner authorized a bounded Neon-only proof in the existing
Free project in AWS US East 2 (Ohio). The temporary Function used no database
client or provider credential. The approved live probe wrote only its own
diagnostic log records. All times below are Europe/Sofia (UTC+02:00).

| Observation | Evidence |
| --- | --- |
| Public gateway | An unsigned POST and a POST with a forged invocation header and matching envelope both returned HTTP 401. |
| Browser closure | The fresh Chromium instance disconnected at 20:00:27.895, before the trigger was enabled. |
| Native delivery | The first scheduled occurrence at 20:03 was admitted at 20:03:00.992. Its response requested one controlled native retry. |
| Native retry | At 20:03:04.039 the same invocation digest and scheduled timestamp appeared with one previous attempt. The probe rejected the duplicate dispatch. |
| Window expiry | The 20:04 occurrence was rejected as expired at 20:04:01.084. The window had closed at 20:03:58. |
| Owner disablement | At 20:04:08 the owner disabled the trigger. Neon readback returned `enabled: false` and `next_run_at: null`. |
| Removal | The exact temporary trigger and Function were removed. At 20:04:17 inventory confirmed one project branch, two existing read-only Functions and zero triggers. |

The uploaded probe ZIP had SHA-256
`6470bbb1967b3129edd76b103243a8e373141ffecdbcfa555337590393ecec89`.
Temporary branch creation was rejected and inventory confirmed no new branch.
A separate project was outside the approved scope. The proof ran in the
existing project with database and provider credentials disabled.
The probe used Neon retry history and process memory. Disposable PostgreSQL
verified the durable fence locally. Durable replay rejection in a deployed D1
executor still requires qualification.

The existing partial/no-go verdict and OCI #210 hold remain in force. A live D1
resource lifecycle requires separate approval, current account evidence,
qualified write exclusion and independent cleanup.

[Neon native trigger authentication and retry behavior](https://neon.com/docs/compute/functions/triggers/overview#confirming-a-request-came-from-neon)
