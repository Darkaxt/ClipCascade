# Full client review, 2026-12-16

Request: a full review of the Android and Windows clients after the Android app kept
dying on the owner's Galaxy Z Fold7 (no crash log available; the phone is not on ADB).

Auditor: Astra 6.3 ("ClipCascade Auditor"), request `clipcascade-1797433946381`,
verdict BLOCK at `9ff1cfb9b45cc73f0ec0bf084e6720b9abd63001` (3.2.0.41); round 2 BLOCK at
`a54768cdc8aeab545380b8658c6675d2d8f668f6` (reopened A6-A8, new A28); round 3 BLOCK at
`c0acefd80bc6abbba29f97662be7b5405e8f8408` (A6, A8 still open; A7, A28 resolved); round 4 BLOCK at
`64beca12d7207c5db4c800fe8c31f763d02e2ce6` (A6 still open on Android; A8 resolved). Round 5: AUTHORIZE at
`79a7e42f3e20652bfa4dcf588419e23299258cae` (all seven blockers closed). Findings are
filed as GitHub issues labelled `audit` by the auditor; this ledger records the
manager's ruling and where each one is fixed.

## Ruling and status

| ID (issue) | Severity (ruled) | Finding | Status |
|---|---|---|---|
| A1 (#4) | blocker | Screen-off/wake STOMP retirement waits unbounded for a DISCONNECT receipt and stalls the whole foreground loop | Fixed in 3.2.0.42: `StompRestart.js` forced, bounded (5 s) restart with cancellation check; used by idle/wake and recovery |
| A2 (#5) | should | Idle reconnect delay and heartbeat assigned after activate; wake re-cycles a connecting client | Fixed in 3.2.0.42: both values set before one forced restart per state change |
| A3 (#6) | blocker | No dependable restart after process loss (Notifee FGS is START_NOT_STICKY; recovery via background startService) | Fixed in 3.2.0.42: native `SyncForegroundService` (START_STICKY, remoteMessaging) owns the foreground service and starts the JS runner cold; runner registered at module load; watchdog probe no longer skipped without notification permission |
| A4 (#7) | should | Boot/update receiver unguarded, no preference check | Fixed in 3.2.0.42: `BootReceiver` checks intent natively, starts the native service, handles refusal |
| A5 (#8) | blocker | Runtime failure persisted as Stop and leaked transport/capture | Fixed in 3.2.0.42: failure keeps `wsIsRunning`, per-run cleanup in `finally`; native service retries the runner with backoff |
| A6 (#9) | blocker | Offline startup erased valid auth (Android); Windows API-key login treated unknown as rejected | Fixed in 3.2.0.42: three-state session result (valid/rejected/unknown); only rejection clears auth on both clients. Round 2 (reopened): a redirect to the `/login` page now counts as rejection on both clients (Android final URL, Windows `Location` path); other redirects stay unknown. Round 3 (reopened): the login page must be on the configured server's own origin and base path, so a proxy's sign-in page on another host stays unknown. Round 4 (reopened, Android): any reply whose final URL is on another origin is unknown before its status is read, so a proxy's 401/403 no longer clears the login |
| A7 (#10) | should | Stop could hang or be undone | Fixed in 3.2.0.42: bounded Stop wait then native stop; poll restarts only on current intent; stale inactive flag cleared on Stop. Round 2 (reopened): the startup render no longer toggles the service; the poll only re-posts the notification of a running service and never writes intent; the native watchdog rechecks intent after its probe before flagging, restarting or alerting |
| A8 (#11) | should | One transient Shizuku read failure permanently paused capture | Fixed in 3.2.0.42: startup read retries and a consecutive-failure budget before declaring unsupported. Round 2 (reopened): only missing-API errors (NoSuchMethod/Field, ClassNotFound, Unsupported, Linkage) mean unsupported; other read failures report disconnected with a 5 s-5 min backoff; Shizuku status events during capture start are buffered and replayed. Round 3 (reopened): a stop seen during startup is kept even if `connected` follows, and the native start is rejected (`disconnected`) when a binder death invalidated it, so the health poll starts capture afresh |
| A9 (#12) | should | Legacy overlay window exceptions escape | Overlay add/update/remove guarded, idempotent finish: fixed in 3.2.0.42. Shared reader process per reader: deferred to 3.2.0.43 |
| A10 (#13) | should | File/image peak memory unbounded | Fixed in 3.2.0.42: 64 MiB streamed read cap, 32 M pixel decode cap, OutOfMemoryError handled |
| A11 (#14) | should | Storage errors mimic Stop or a successful probe | Fixed in 3.2.0.42: read errors throw, failed writes return false, probe fails when the ping is not written |
| A12 (#15) | should | Cold Share/Process Text dropped | Deferred to 3.2.0.43 (not part of the dying-app symptom) |
| A13 (#16) | should | Echo suppression hides fresh copies; overlay ignores origin marker | Deferred to 3.2.0.43 |
| A14 (#17) | should | Duplicate delivery side effects before applyOnce | Deferred to 3.2.0.43 |
| A15 (#18) | should | Delivered text replayable as empty | Deferred to 3.2.0.43 |
| A16 (#19) | should | P2P reconnect survives Stop/replacement | Deferred to 3.2.0.43 |
| A17 (#20) | should | UTF-8 split across P2P fragments; unbounded fragment reassembly | Deferred to 3.2.0.43 |
| A18 (#21) | should | P2P sends reported Sent with no open channel | Deferred to 3.2.0.43 |
| A19 (#22) | blocker | Windows sent the session cookie to public metadata requests; raw STOMP frames logged | Fixed in 3.2.0.42: no Cookie on metadata requests; STOMP and P2P signalling log command/type only |
| A20 (#23) | blocker | Windows could persist the typed password with Save Password off | Fixed in 3.2.0.42: `Config.persistable_password` saves only a hashed password when Save Password is on |
| A21 (#24) | should | Windows requests and disconnect join without timeouts | Fixed in 3.2.0.42: 15 s request timeout; disconnect join bounded to 10 s |
| A22 (#25) | should | No missed STOMP heartbeat deadline on Windows | Deferred to 3.2.0.43 |
| A23 (#26) | should | First Windows message can be lost before readiness | Deferred to 3.2.0.43 |
| A24 (#27) | should | Immediate Windows paste can overwrite a newer local copy | Deferred to 3.2.0.43 |
| A25 (#28) | should | Download truncates same-name file; duplicate basenames collapse | Deferred to 3.2.0.43 |
| A28 (#31) | blocker | Fresh install could not reach the login screen when the server was unreachable; sign-out waited on the server | Fixed in 3.2.0.42 (round 2): an unknown session result keeps the workspace only for a client with a stored session (API key or CSRF token); sign-out clears local auth in `finally` and reports the server outcome |
| A26 (#29) | maintenance | Blocking WorkManager query and duplicate REPLACE scheduling | Later refactor |
| A27 (#30) | maintenance | Activity view accumulates tooltips and wheel handlers | Later refactor |

Deferral reason: 3.2.0.42 fixes every blocker and the shoulds tied to the service dying
or to credentials; the deferred shoulds are independent delivery-correctness bugs that
would hold back the fix for the dying app. They stay open as `audit:deferred` issues (#15-#21, #25-#28; #12 stays open for its shared-reader part) and
are fixed in 3.2.0.43.

## Checks for 3.2.0.42

- Mobile Jest: 27 suites, 117 tests passed (pipeline gate), after round 3.
- Desktop unittest: 117 tests passed (pipeline gate), after round 3.
- Android `:app:testReleaseUnitTest :app:lintRelease :app:assembleRelease`: BUILD SUCCESSFUL through the Gradle gate after round 3 (3 unit-test classes, 4 tests, 0 failures).
- Not run: on-device verification on the Fold7 (not on ADB; the owner installs Android
  updates himself). Windows clipboard checks while the session is locked return
  OpenClipboard error 5, which is expected, so they were not run.

## 3.2.0.43: the deferred findings

Every deferred should, the shared-reader part of #12 and both maintenance findings are
fixed in 3.2.0.43 (audit base `79a7e42f3e20652bfa4dcf588419e23299258cae`).

| ID (issue) | Fix in 3.2.0.43 |
|---|---|
| A9 (#12) | `ClipboardListenerModule`: each logcat reader owns its process and stop flag; a late cleanup only touches its own reader |
| A12 (#15) | `MainActivity` queues shares natively (`PendingShares`); the runner takes them once (`takePendingShares`, `SHARED_PENDING`), sends when connected, reports shares older than 120 s; sync off shows a toast |
| A13 (#16) | Android drops only the app's own image file and native-marked writes; the time window is gone; the legacy overlay checks the write-origin marker |
| A14 (#17) | Android: Received/Applied rows and file clearing only on the first application; completed retries are only re-ACKed |
| A15 (#18) | Both clients: the Delivered ACK updates the original Sent row by delivery ID and keeps its replay text; status-only rows are never replayable |
| A16 (#19) | Both clients: P2P signalling retries are bound to their run and socket, rechecked after the backoff and cancelled by Stop |
| A17 (#20) | Both clients: fragments split at code points; count/index validated; buffered bytes capped; incomplete transfers expire after 60 s; wire format unchanged |
| A18 (#21) | Both clients: Sent only when a data channel accepted the item, otherwise "No recipient available"; P2P file offers are recorded as Available |
| A22 (#25) | Windows: a missed STOMP heartbeat closes the client despite WebSocket pongs; Reconnect replaces a client still marked connected |
| A23 (#26) | Windows: cipher set before connecting (sign-in and enrollment); readiness published before the subscription receipt |
| A24 (#27) | Windows: an immediate paste is cancelled by a newer copy; ACK checks generation and connection |
| A25 (#28) | Both clients keep same-basename files distinct ("name (1).ext"); Windows downloads never overwrite an existing file |
| A26 (#29) | `PeriodicRecovery`: one schedule with `UPDATE`, no blocking query on the UI thread |
| A27 (#30) | Windows Activity view binds the wheel once and releases tooltips of redrawn rows |

## Checks for 3.2.0.43

- Mobile Jest: 29 suites, 145 tests passed (pipeline gate), after audit round 1.
- Desktop unittest: 132 tests passed (pipeline gate), after audit round 1.
- Android `:app:testReleaseUnitTest :app:lintRelease :app:assembleRelease`: BUILD SUCCESSFUL through the Gradle gate (ticket `842786fc`, attempt 2; 3 classes, 4 tests, 0 failures).
- Release verification script passed: versions, hashes, Android signer, 40 native libraries unchanged from 3.2.0.42, packaged retry guard, Windows source modules, 52 control assets.
- Not run: on-device checks on the Fold7 (not on ADB) and a live Android-Windows P2P round trip; fragment compatibility is covered by tests that use the other client's format.

### Audit of 3.2.0.43 (Fable, request `clipcascade-1797452905332`)

Round 1: BLOCK at `6b8545b` (R3 not met).

| ID (issue) | Severity (ruled) | Finding | Status |
|---|---|---|---|
| A1 (#32) | should, blocks R3 | Windows refused fragments over 15360 bytes, which 3.2.0.42 Android sends for non-ASCII text | Fixed: no per-fragment upper bound; the total budget bounds the buffer |
| A2 (#33) | should | Windows reassembly cap fixed at 64 MiB, refusals silent | Fixed: budget from the configured limit (limit x 2 + 64 KiB, at most 256 MiB, as on Android); one log line and Error row per refused or expired transfer |
| A3 (#34) | maintenance | Dead SHARED_TEXT/IMAGE/FILES listeners and 5 s de-duplication | Fixed: removed |
| A4 | nit | Poll loop awaited share sends; a notification error failed the run | Fixed: not awaited; reporting never throws |
| A5 | nit | Shares taken but unsent when the run ended were dropped silently | Fixed: reported (notification and Error row) when the run ends |
| A6 | nit | Windows sends no applied ACK for received files | Declined: both clients treat a file offer as Available, not applied (Android `applyInboundClipboard` returns false for files too); an ACK means the clipboard was written |

Round 2: AUTHORIZE at `ae9b1a5` (A1-A5 resolved, A6 decline accepted), with new findings:

| ID (issue) | Severity (ruled) | Finding | Status |
|---|---|---|---|
| A7 (#35) | should, introduced by 3.2.0.43 | The 60 s expiry of an incomplete P2P transfer counted from the first fragment, so a large transfer still arriving after 60 s was discarded | Fixed on both clients: the deadline runs from the last fragment accepted |
| A8 | nit | Windows wrote one Error row per fragment whose id is not a string | Fixed: reported once per reason |
| A9 | nit | On a failed run, a share arriving during transport cleanup was taken into the ended run and neither sent nor reported | Fixed: share listeners are removed before the held shares are reported |

Round 3: AUTHORIZE at `3b16b8f` (A7-A9 resolved, no new findings).

Audited by Fable at 3b16b8fa5108f642331ecd8c17691132168c6ff2: AUTHORIZE (8 findings fixed, 1 declined)
