# Twitch DVR v1.8 - Release Notes

What's New in Version 1.8:

- More reliable clips, recordings, and Full VOD downloads:
  - Canceling a download now works right away, even while it is still preparing.
  - Clips, recordings, and Full VOD downloads no longer conflict with each other, and switching channels stops active clip or full-stream downloads cleanly.
  - If a download hits an error, it stops cleanly instead of continuing in the background.
  - Improved handling when stream quality changes mid-clip and fixed issues reading some Twitch playlists.
  - Made back-to-back recordings safer so finishing one recording cannot interrupt a new one.

- Better DVR, speed control, and Continue VOD behavior:
  - Prevented DVR info from accidentally being picked up from another channel.
  - Improved Continue VOD so it does not jump to an older video from earlier in the day when a stream has archiving turned off.
  - Fixed paused streams drifting away from their true timestamp before continuing on the VOD.
  - Allowed slower speeds (0.5x and 0.75x) on live streams without snapping back to 1x, and resets speed to 1x if you hide the speed button.
  - Avoided slowing down unrelated Twitch requests when a page loads.

- Lighter and cleaner:
  - Reduced background CPU usage on busy Twitch chat pages.
  - Removed an unused `downloads` permission and cleaned up old code.
  - Dimmed the Shortcuts card in the popup when the extension is disabled, and updated the description to show the full 0.5x-2x speed range.

---

Previous Changes (v1.7):

- Raid Handling for Continue VOD on Stream End:
  - Triggers VOD continuation right away when a raid banner/overlay appears and the archive VOD is ready, instead of waiting for `user.stream` to go offline while Twitch's raid countdown redirects away.
  - Recovers the rewound channel's VOD snapshot across Twitch raid redirects (`?referrer=raid` via SPA navigation or full page reload), stops any active recording cleanly, and prevents the continuation banner from cancelling on the raided channel URL.

---

Previous Changes (v1.6):

- Fixed Continue VOD on Stream End Reliability:
  - Fixed a timer-state leak where retry timers spawned during initial live-to-DVR playback transitions left `offlineCheckTimer` set after exiting, blocking later stream-end VOD continuation checks.
  - Added `try / finally` and timer cleanup guards so offline check state always resets cleanly between attempts, and skipped transient `emptied` drop triggers during quick seekbar transitions.
  - Preserved the rewound DVR snapshot while Twitch's `Skip to Live` state is active, added recent-archive VOD lookup and `archiveVideo` metadata sync fallbacks, expanded offline overlay/drop detection, and prevented lagging `lengthSeconds` metadata from skipping continuation when visibly rewound.

---

Previous Changes (v1.5):

- Improved Continue VOD on Stream End Reliability:
  - Fixed live-edge calculation in DVR mode so `video.duration` is checked alongside MSE `seekable.end`, preventing the rewound playback snapshot from clearing early while behind live.
  - Bound `<video>` event listeners on player/video swaps even when player controls are already mounted or hidden, and refreshed snapshot state when VOD metadata updates.
  - Expanded offline GQL check retries when an offline overlay, ended video, or unmounted player is detected so brief Twitch stream-status lag doesn't abort continuation.

---

Previous Changes (v1.4):

- Continue VOD on Stream End:
  - When watching behind live in DVR mode and the broadcaster goes offline, a cancellable 3-second banner lets you continue watching seamlessly from your exact timestamp on the archived VOD without getting cut off by the offline or raid screen.
  - Automatically finishes any in-progress recording or clip download before navigating.

- Opt-In Full VOD Download & Live-Edge Recording Split:
  - Added an opt-in "Full VOD" button setting under Record & Clips to save an entire stream from 00:00 up to now, with automatic ~800 MB / 30-minute part splitting and cancellation support to prevent high RAM usage on long streams.
  - `[REC]` now consistently records the live broadcast edge while `[Clip]` stays anchored to your current playhead position.

- Compact Settings Popup Redesign:
  - Redesigned both the Record & Clips and Player tabs into a compact, no-scroll layout with clear tooltips and keyboard focus indicators.

---

Previous Changes (v1.3):
- Eliminated redundant local MediaRecorder buffering during Server DVR recordings when a stream VOD archive is available.
- Replaced the 1.5s DOM polling interval with a debounced MutationObserver and per-tab stream status updates.
- Fixed live-edge rewind/clip edge cases, fullscreen speed flyout placement, speed auto-reset on catch-up, and worker-pool segment downloading.

Previous Changes (v1.2):
- Eliminated 24/7 background MediaRecorder/captureStream buffering during normal live playback.
- On-demand Server DVR clipping and recording with local fallback only when needed.

Previous Changes (v1.1):
- Lossless Server DVR live recording ([REC] button) in pristine 1080p60 MP4.
- Quick Clip button ([Clip 2m]) with playhead-aware clipping.
- Centered player controls layout with balanced group spacing.
- Real-time download progress HUD feedback.
- Enhanced Twitch CDN host permissions for high-speed multi-threaded downloads.

Previous Changes (v1.0):
- Live stream DVR timeline scrubbing and rewinding without requiring Turbo or user login.
- In-player quick-seek buttons (30s, 1m, 3m, 5m, 10m, and 30m).
- Proactive GraphQL VOD manifest discovery.
- Playback speed multipliers (0.5x to 2x) with auto-reset upon reaching the live edge.
- Dedicated speed button toggle and native Twitch settings gear menu integration.
- Keyboard shortcuts for seeking, jumping to live, and speed control.
- Homepage carousel autoplay prevention.
