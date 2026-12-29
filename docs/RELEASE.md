# Building and releasing the clients

Android and Windows share one version (`version.json`). Status and open work are in the GitHub issues, what each release changed is in [releases](releases).

## Client release

1. `tools/build_client_release.ps1 -Stage Verify` runs the desktop and mobile tests and a read-only clipboard check. That last check fails with `OpenClipboard` error 5 while the Windows session is locked. Record it as not run; it is not a ClipCascade fault.
2. `tools/build_client_release.ps1 -Stage Android -BuildTicket T -BuildAttempt N`. The ticket comes from `coordinator-client gradle build-prepare`. Its readiness file must use `ClipCascade_Mobile/src` as the project root, with `android/` as the check's working directory, and must list the bundled JavaScript too. A ticket rooted at `android/` cannot record a fix that only touches JavaScript.
3. `tools/build_client_release.ps1 -Stage Windows`. Both `-Stage Verify` and `-Stage Windows` create a fresh venv under their scratch folder from `requirements_win.txt` and `constraints_win.txt` (leaving the shared Python 3.11 untouched) and record `pip freeze` in `$release\verification`; `-Stage Windows` also checks that the packaged Pillow version matches `requirements_win.txt`.
4. `tools/verify_client_release.ps1 -ArtifactDirectory <dir> -WriteSums -BaselineAndroidApk <previous APK>`. The baseline is the APK of the last release.
5. After publishing, keep only the new release's local artifacts; they are the next baseline.

To replace a running Windows client, stop it and retry the copy until the exe is no longer locked, then start it.

## Build tool updates

Check with `tools/verify_android_toolchain.ps1 -Stage Configure`, then `-Stage Release`. If the rebuilt APK is functionally the same as the released one, the update is a pushed commit, not a release. Restore the tracked `app-release.apk` after a verification build.

## Why some things are the way they are

- The Windows onefile build unpacks to `%LOCALAPPDATA%\ClipCascade\runtime`, not `%TEMP%`: Windows' own clean-up deleted the unpacked UI files there, which left the Control Room blank.
- On Android, Start and Restart ask for the battery optimization exemption. On a Samsung phone, apps without it were force-stopped in nightly batches, and a force-stopped app stays dead until it is opened.
