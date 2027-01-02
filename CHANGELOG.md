# Kadr changelog

## 1.1.0, 2 January 2027

- Save a new recording under another name and only that file stays. An untouched recording is moved to the place you choose. After an edited export, the full recording goes to the Trash when you close the editor, unless you keep it.
- Translate in 56 languages on your computer, offline. Kadr detects the language of a screenshot and offers to download its pack. Manage packs in the new **Translation** settings. The open packs come from Mozilla, and they replace the languages that macOS downloaded for Kadr. Translation now also works offline on Windows and on macOS versions before 26.
- Choose how a recording is shown on the screen: the control bar, a softly pulsing red dot, or nothing. Put it at the top, at the bottom, or in a corner. Point at the dot to open the controls. On macOS, the indicator now also stays on the screen while you record your only display, and the video does not contain it.
- Star screenshots and recordings in the library. Favorites are never removed automatically, do not count toward the limit, and have a filter of their own.
- Zoom to clicks in the video editor. The picture smoothly moves in on the places you clicked and back out. Choose 1.5x or 2x and remove the clicks you do not need on the timeline. It works for recordings made from this version on: they remember the time and place of clicks, and the file you share carries them too.
- Save the last 30 seconds of the screen on macOS 14 and later. Turn on the buffer in the menu bar or in the recording settings, then save a clip from the menu bar or with a shortcut. Clips have no sound. The buffer stays in memory and is off after Kadr restarts.
- Make subtitles from speech in the video editor on macOS 26 and later, in Russian and English. The speech is recognized on your Mac. Correct the lines, then save them as an SRT file next to the video or also draw them into the picture.
- Hide personal data in a screenshot with one button: email addresses, phone numbers, bank cards, IBANs, keys and passwords. Each find gets its own cover that you can move or delete. Check the picture by eye, because the search can miss things.
- On macOS, text recognition no longer misses small text in large screenshots, such as a whole display. This also helps copying text, translation and search in the library.

## 1.0.21, 26 December 2026

- Highlighted clicks no longer leave pieces of the yellow ring in a video when the picture on the screen does not change.

## 1.0.20, 26 December 2026

- Window recordings on macOS no longer show the system's sharing badge in place of the window buttons. While the window is minimized or on another desktop, the video keeps its last picture.

## 1.0.19, 25 December 2026

- Remove parts from the middle of a video in the editor. Press X at the start and at the end of a part, drag its edges on the timeline, or restore it. Undo and redo work for trims and removed parts.
- When only the audio of a video does not fit the chosen format, export copies the picture and encodes just the audio.
- Edited screenshots stay editable in the library. Open one again to move or change its annotations and to change or remove the backdrop. Areas you pixelate, blur, or erase become part of the image and cannot be uncovered.
- Undo a deletion in the library with the Undo button or Cmd/Ctrl+Z.
- New screen recordings appear in the library with a preview and duration. Filter the library by screenshots or recordings.
- On macOS, text recognition reads every language that Apple Vision supports, including Chinese, Japanese, Korean, Arabic, and Thai. Translate into any language that Apple Translation offers on your Mac. On Windows, choose from 20 languages for the online translator.
- Choose the delay and the capture mode for a delayed screenshot. Escape cancels the countdown.
- Highlight mouse clicks in screen recordings. Turn on **Highlight clicks** in the recording panel to draw a short ring around each click. It is off by default and needs no extra permission.
- Pause or mute a recording with a global shortcut or a `kadr://` link.
- Check for updates in Settings. The automatic daily check is off until you turn it on.
- Default file names follow the interface language, so English names no longer contain Russian words. Names you typed yourself stay as they are.
- Kadr keeps an error log on your computer. Open it from Settings when you report a problem.
- Large screenshots reach the clipboard sooner, and Kadr no longer freezes while it compresses them.
- When a screenshot cannot be saved to disk, Kadr still copies it to the clipboard and shows an error.
- Screenshots start faster and window and display recordings use less processor and graphics time on macOS. Kadr captures at the output size and no longer compresses the frozen screen to PNG.

## 1.0.18, 22 December 2026

- The Windows installer is now an EXE. It replaces the MSI, removes a Kadr version installed from the MSI, and keeps your settings and library.
- Choose the video resolution before you record.
- Recording a region uses less processor time. The dashed frame no longer moves, and the recording light blinks without a fade. On an Apple Silicon Mac with a 75 Hz display, the frame and controls dropped from about 36% to 3% of one core.
- Paused recordings no longer process frames. Manual scrolling capture, PNG auto-save, library search, and the editor color picker also do less repeated work.
- Replacing a recording keeps its separate microphone and system audio tracks. A video without a trim no longer loops near its end.
- Fixed the editor leaving an annotation that Undo could not remove when you switched tools while drawing, Undo restoring a halfway position after text recognition, a selection staying in place after a crop, and a damaged image removing the current backdrop.
- Fixed active window capture failing when the display capture fails, and Repeat Area after a display resolution change.
- Fixed scrolling capture stopping without a message after an error, losing the last frame, and scrolling too far in short regions.
- An open library search now shows newly recognized text. The "Yesterday" label is correct when daylight saving time changes.

## 1.0.17, 17 December 2026

- Fixed startup races when the selection overlay, scrolling capture panel, or recording countdown receives a start message before initialization completes. Escape now cancels the overlay even if initialization is incomplete.
- Fixed scrolling capture trimming sticky footers across multiple small scroll steps without duplicating rows. Pressing Enter in auto-scroll mode before starting now starts scrolling instead of canceling.
- Fixed pinned click-through windows so you can restore mouse interaction from the tray menu. Fixed dragging from the corner preview thumbnail and added WebP support to preview saves.
- Fixed image editor focus trapping after editing numeric inputs, backdrop color picker closing on drag, right- and bottom-edge pixelation transparency leaks, spotlight dim bleeding past rounded backdrop corners, duplicate text-only conceal OCR, infinite conceal spinner redraws, uncancelled background-removal debounce timers, and live text-editor caret contrast and font weight.
- Fixed macOS WebM recordings with system audio only hanging FFmpeg on save. Buffered FFmpeg stderr lines across carriage returns and preserved probe headers on files with large metadata.
- Fixed recorder panel errors leaking between the Window and Screen tabs, video editor speed preview, crop size-list updates, thumbnail cancellation on release, and Russian keyboard shortcuts in the library, pin, and video editor windows.
- Fixed Settings hotkey recording leaving global shortcuts disabled after switching tabs, stale hotkey conflict indicators, opening uncreated default save folders, broken-path drag grants, and macOS relauncher spawning on a canceled quit.
- Serialized fast-path library writes against early edits from the preloaded editor, fixed native helper idle recycling after cold-start Vision calls, and throttled polygonal lasso overlay redraws.
- Consolidated media extension lists, MIME types, file drag-out, image save encoding, and shared recorder options, removed stale overlay IPC channels, and added an IPC allowlist contract test.
- Updated transitive dependencies (`cross-spawn`, `minimatch`) to address known security advisories.

## 1.0.16, 22 November 2026

- This is the first public release. The source code uses the MIT License.
- This release includes a free build of FFmpeg 8.1.3 compiled from source without `--enable-nonfree`. The app includes the FFmpeg licenses and build configuration. The release includes the source archives.
- The Windows release comes as an MSI installer and a ZIP archive.
- The app includes the MIT License and third-party notices. The installers omit tests, documentation, and utility scripts.
- The macOS builds use ad hoc signing. After an update, macOS may ask for screen recording permission again.

## 1.0.15, 20 November 2026

- In region selection, click a highlighted window to capture it with its tooltips and context menus. Kadr crops the window from a frozen frame and extends the selection to include same-app pop-ups outside the window. The highlight shows the area Kadr will capture.
- Window mode still captures an ordinary window with its shadow and transparency. If a menu or tooltip is open over it, Kadr uses the frozen frame.
- The macOS builds use a persistent signing key. macOS will keep screen recording permission across subsequent updates. If you switch from an ad hoc build, grant permission once more.

## 1.0.14, 20 November 2026

- On macOS, region capture, window capture, text recognition, translation, and the color picker now include tooltips, hover highlights, pop-up panels, and open menus. Kadr captures the screen before it shows the selection overlay. The overlay appears about 150 ms later.
- If an editor tries to save an older revision of a library image, Kadr saves a separate copy and keeps the original.
- The editor asks before closing a capture or library item with unsaved changes. A second close request during a save does not start another save.
- Resetting settings applies the defaults for keyboard shortcuts, the tray icon, and launch at login immediately.
- If fallback capture with `screencapture` fails on one display, Kadr deletes frames it already saved from other displays.
- Electron now uses version 44.11.5. GitHub Actions now use Node 24.

## 1.0.13, 12 November 2026

- On macOS, capture preparation refreshes the list of windows and displays without taking a test screenshot. This prevents the test screenshot from overlapping the requested capture.
- On macOS 26 and later, the helper uses the ScreenCaptureKit single-screenshot API to capture displays.
- If ScreenCaptureKit refuses a capture, the helper checks screen recording permission separately so it can report the cause more accurately.
- A regression test checks consecutive screenshots when preparation and capture start at the same time.

## 1.0.12, 12 November 2026

- Fixed the Windows path tests and the rotated video export test. The video test now sets the rotation matrix through FFmpeg.
- GitHub Actions uses Xcode 26.3 to build the native helper for both macOS architectures.
- This release has macOS builds for Apple Silicon and Intel, plus an installer and a portable build for Windows x64.

## 1.0.11, 12 November 2026

- Hidden areas stay covered in both frames of a before-and-after GIF.
- Concurrent video exports save to separate files and preserve existing copies.
- Copying a capture manually cancels any pending automatic copy of the original.
- Fixed filename collisions during concurrent saves, library recovery after an interrupted index write, and stale thumbnails after a failed edit.
- The editor marks a document as unsaved as soon as you change the backdrop or type. You can save while typing. Text recognition and background removal discard outdated results. Copy and Save run in order. Both GIF frames use the same revision.
- Closing or crashing a capture window releases its session. Scrolling requests time out, and scrolling captures respect the height limit. If a display disappears, Kadr will skip sources with a different known display ID.
- Canceling recording setup releases resources that arrive after cancellation. Fixed rotated video dimensions and races between import, delete, and export. Keyboard shortcuts recover after a settings failure.
- Failed reads or saves preserve the raw recording, separate audio, and the completed intermediate file. Kadr still cleans up after a successful save.
- The editor stops building a selection outline when it reaches the complexity limit.
- Updated Electron within version 44 and updated the build tools. The minimatch fix applies only to vulnerable versions 7 through 10. Dependent tools still use the version 3 and 5 APIs they require.
- Added regression tests and a repeatable editor check with synthetic 1080p and 4K images.

## 1.0.10

This version includes fixes from the project audit and local 1.0.9 changes that had yet to reach Git.

- Clicking the app icon brings an open editor forward or restores a minimized window. Kadr no longer opens settings over an existing document.
- The preloaded editor gets the capture pixels even if its window loads late, before the PNG appears on disk. If an image fails to load, the editor shows an error instead of a blank canvas.
- Save and Copy use a consistent document snapshot and leave newer edits marked as unsaved. The editor discards translation results if the image changes.
- Canceling a video export prevents subsequent file replacement. Kadr runs repeated export jobs in order, keeps the selected audio track, and checks its codec. Audio exports respect disabled sound sources.
- Kadr writes settings, images, and the library index to temporary files before replacing the originals atomically. The index has a backup. Late text recognition results cannot return redacted text to search. When you quit, Kadr finishes writing new captures and the index without waiting for background text recognition. If you cancel quitting, later saves still work.
- The main process restricts interprocess communication by page and to the main frame. File access requires a choice by the user and applies to a specific window. The scrolling capture worker keeps the permission it needs for the video stream.
- Launching or updating Kadr preserves system permissions. Sending recognized text to the online translator requires explicit confirmation.
- The macOS package includes offline text recognition for use when the system service fails.
- Fixed the standard build script for the universal Swift helper.

The checks included `npm test`, `npm run test:electron`, and a local macOS build. The tests use synthetic images and videos in a separate temporary profile. Testing on Windows, capture across multiple physical displays, and system permissions require separate checks.
