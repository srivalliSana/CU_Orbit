# CU Orbit Desktop

An Electron wrapper around the web portal (`https://letsconnect.cutm.ac.in/portal`) — adds a taskbar/dock icon, a tray icon that keeps the app running in the background, native desktop notifications (free: Electron's Chromium already implements the Web Notifications API the portal calls), and silent auto-update.

## Why it can't be built from this repo's Linux/WSL environment

- **Windows installer (NSIS `.exe`)**: can technically cross-build from Linux with Wine, but is unreliable and not how this is set up.
- **Mac installer (`.dmg`)**: Apple's tooling for building and code-signing a `.app`/`.dmg` only runs on macOS — there is no way to produce a real one from Linux at all.

Both are built by the GitHub Actions workflow at `.github/workflows/desktop-release.yml`, which runs on real `windows-latest` and `macos-latest` runners.

## Releasing a new version

1. Bump `"version"` in `desktop/package.json`.
2. Commit, then tag and push: `git tag desktop-v1.0.1 && git push origin desktop-v1.0.1`
3. The workflow builds both installers and uploads them as a workflow artifact (zip).
4. Download that artifact from the Actions run, then upload its contents to the server the same way an APK is uploaded today:
   ```
   scp dist/* ubuntu@vm-225:/opt/CU_Orbit/server/downloads-desktop/
   ```
   The folder must end up containing, for each platform, the installer **and** its `latest.yml` / `latest-mac.yml` update-metadata file — electron-updater reads those to know a new version exists. Installed apps pick it up automatically within 4 hours (or immediately on next launch).

## Local development

```
cd desktop
npm install
npm start
```

## Unsigned Mac builds

The Mac build isn't code-signed (that needs a paid Apple Developer account). Users opening it the first time will see "can't be opened because it is from an unidentified developer" — right-click → Open (or System Settings → Privacy & Security → Open Anyway) gets past it. Auto-update still works fine unsigned.
