# NetFilla — Android APK, Windows PC App (.EXE), & iOS/Web App

A 100% ad-free cinema streaming suite featuring a clean NetFilla catalog interface, an installable **Android APK** (`android/`) powered by the open-source **LibVLC (`org.videolan.android:libvlc-all:3.6.5`)** native media player, a **Windows PC `.exe` desktop app** (`pc/`), and an **iOS Safari Home-Screen Web App (PWA)** (`public/manifest.webmanifest`).

## What's Inside

- **100% Native Android App + Open-Source LibVLC Player (`android/`)**:
  - Built directly in Kotlin (`MainActivity.kt`, `DetailsActivity.kt`, `SearchActivity.kt`, `XtreamRepository.kt`, `UserPrefsStore.kt`) with **zero WebView wrapper** — direct bundled-credential login (`assets/xtream-config.json`), native Home/Movies/Web Series/Live TV/My List/Profile tabs, Continue Watching, and instant search.
  - Tapping **Play** on any movie, series episode, or Live TV channel opens **`PlayerActivity`** natively inside the same APK using **LibVLC (`3.6.5`)**, supporting **MKV, HEVC/H.265, H.264, 10-bit, AC-3, E-AC-3, DTS, AAC, TS, and M3U8** with hardware decoding, audio dub & subtitle pickers (plus `.SRT/.VTT` loading), gesture volume/brightness, aspect ratio toggle, and episode navigation.
- **Windows PC Desktop Software (`pc/`)**:
  - `pc/build-pc-exe.ps1` compiles **`NetFilla.exe`** (native Windows GUI executable embedding the NetFilla server, web UI, config, and icon) using Windows `.NET Framework`. Launches locally with hardware video decoding and 1-click **Open in VLC** desktop support.
- **iOS Web App (PWA) & Web Player (`server.js`, `public/`)**:
  - Includes Apple Touch PNG icons (`apple-touch-icon.png`, `icon-192.png`, `icon-512.png`), `manifest.webmanifest`, offline-shell Service Worker (`sw.js`), Artplayer + `hls.js`, and 1-tap handoff to free **VLC for Mobile** (`vlc-x-callback://`) or **Outplayer** (`outplayer://`) for iPhone/iPad MKV/HEVC/AC-3 playback without jailbreaking.
- **GitHub Actions CI (`/.github/workflows/build-apk.yml`, `build-pc-exe.yml`)**: Automatically builds Android Phone (`NetFilla`) + Android TV (`NetFilla TV` Leanback D-Pad) release APKs and Windows `NetFilla.exe` artifacts whenever pushed to your private repository.

## Building the Android Phone & TV APKs Locally

```bash
cd android
./gradlew assembleMobileRelease assembleTvRelease
```

## Building the Windows PC EXE Locally

```powershell
powershell -ExecutionPolicy Bypass -File .\pc\build-pc-exe.ps1 -OutExe .\NetFilla.exe
```

## Building the Android APK Locally

```bash
cd android
./gradlew assembleRelease
```

The compiled APK is output to `android/app/build/outputs/apk/release/app-release.apk`.

## Private GitHub + Vercel Deployment (Web)

1. For **Web-only Vercel hosting** (easiest via GitHub browser upload, ~34 files total), upload the **contents inside** `netfilla-movi-update` directly to the root of a **Private** GitHub repository (`api/`, `lib/`, `public/`, `package.json`, `server.js`, `vercel.json`, `xtream-config.json` must sit at the repository root — not inside a subfolder).
   For the **full repository** (Web + Android Phone/TV + Windows EXE), push `netfilla-github-upload` using Git.
2. Import your private repository into Vercel (**Framework Preset**: `Other`, leave **Root Directory** empty `./`; `vercel.json` already configures `"outputDirectory": "public"` and `api/index.js`).
3. In GitHub **Actions** (if using the full repo), download compiled APKs from the `Build NetFilla Android APK` workflow (or use the compiled `NetFilla.apk` / `NetFillaTV.apk` directly).

## Run Web Server & Tests Locally

```bash
node server.js
node --test
```
