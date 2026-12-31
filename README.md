# <img src="extension/icons/32.png" width="32" height="32" alt=""> Deleted YouTube downloads keep coming back?

Offline Queue Helper is a Chrome extension for YouTube Premium. It stops deleted videos from reappearing in Downloads, plays saved copies automatically and reduces CPU usage across tabs.

## Other fixes

- **Offline playback.** YouTube switches to the downloaded copy at your current position. If it’s unavailable, the extension skips repeated checks during buffering.
- **Streaming on unstable connections.** YouTube aims to buffer 45 seconds ahead to cover brief connection drops. This can use more data if you skip ahead or stop early.
- **Resume playback.** Refreshing Downloads preserves your place in each video.
- **Fewer queue scans.** YouTube can save your place in one tab without rechecking every download in another.
- **Faster cleanup.** YouTube checks for leftover audio and video files in batches.
- **Download status.** Completed videos stuck on “Pending” show as downloaded.
- **Download order.** Videos with missing dates use the date you queued them.

## How it works

Chrome runs [`helper.js`](extension/helper.js) on YouTube. It uses the player to switch to downloaded copies and retry stalled deletions once. For on-demand streams, it adjusts the video buffer to the bitrate, up to 128 MiB. It wraps YouTube’s database functions to block stale updates, reuse an unchanged queue and read media keys in batches.

The extension recognizes YouTube’s functions by the operations they perform. If an update changes one of them, fixes that don’t depend on it can still run.

## Install

Download and unzip the repository. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the `extension/` folder. Reload YouTube.

Click the extension icon to see which fixes are active in this tab. **Idle** fixes wait until they’re needed.
