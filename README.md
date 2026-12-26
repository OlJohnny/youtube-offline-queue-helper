# <img src="extension/icons/32.png" width="32" height="32" alt=""> Deleted YouTube downloads keep coming back?

Offline Queue Helper is a Chrome extension for YouTube Premium. It stops deleted videos from reappearing when YouTube refreshes the Downloads list.

## Other fixes

- **Offline playback.** YouTube automatically switches from streaming to the downloaded copy so you can keep watching when Wi-Fi drops.
- **Resume playback.** You can pick up where you left off even after YouTube refreshes your downloads.
- **CPU usage.** YouTube no longer checks every download each time it saves your place in a video.
- **Download status.** Completed downloads no longer get stuck on “Pending”.
- **Download order.** If a date is missing, YouTube sorts the video by when you added it to the download queue.

## How it works

Chrome runs [`helper.js`](extension/helper.js) in the YouTube page. It uses YouTube’s player to switch to the downloaded copy and retry a stalled deletion once. It wraps YouTube’s database functions to block outdated writes and prevent unnecessary scans of all downloads.

The extension recognizes YouTube’s functions by the operations they perform. If an update changes one of them, fixes that don’t depend on it can still run.

## Install

Download and unzip the repository. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the `extension/` folder. Reload YouTube.

Click the extension icon to see which fixes are active on the current tab.
