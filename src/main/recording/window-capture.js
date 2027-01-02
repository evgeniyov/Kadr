'use strict';
// Frames for the recorder on macOS, from native/mac/window-capture. Chromium's own window
// capture makes macOS put a sharing badge over the window's traffic lights, and its display
// capture cannot leave the recording indicator out.

const path = require('path');
const { app, sharedTexture } = require('electron');
const { macosMajor } = require('../native/util');

const COLOR_SPACE = { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', range: 'limited' };

let addon; // null when it cannot be used here

function load() {
  if (addon !== undefined) return addon;
  addon = null;
  if (process.platform !== 'darwin' || macosMajor() < 14) return addon; // older systems have no badge
  const resources = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', '..', '..', 'resources');
  try {
    addon = require(path.join(resources, 'bin', 'mac', 'window-capture.node'));
  } catch (e) {
    console.warn('[recorder] window capture module is not available', e.message);
  }
  return addon;
}

const available = () => !!load();
const displayAsleep = (id) => load().displayAsleep(id);

// target: { windowId } or { displayId, hiddenWindowIds, stopWhenAsleep }. Sends the frames to the page, which
// reads them with kadr.onVideoFrame(). → stop(). onEnd(message) is called once when the
// window, the display or the capture is gone.
function start(webContents, { scale, fps, ...target }, onEnd) {
  let failed = false;
  const onFrame = ({ surface, width, height, timestamp, release }) => {
    if (webContents.isDestroyed()) return release();
    let texture;
    try {
      texture = sharedTexture.importSharedTexture({
        textureInfo: { pixelFormat: 'nv12', codedSize: { width, height }, colorSpace: COLOR_SPACE, timestamp: Math.round(timestamp), handle: { ioSurface: surface } },
        allReferencesReleased: release,
      });
    } catch (e) {
      release();
      if (!failed) onEnd(e.message);
      failed = true;
      return stop();
    }
    sharedTexture
      .sendSharedTexture({ frame: webContents.mainFrame, importedSharedTexture: texture })
      .catch(() => {}) // the page is closing
      .finally(() => texture.release());
  };
  const stop = load().start({ ...target, scale, fps }, onFrame, onEnd);
  return stop;
}

module.exports = { available, displayAsleep, start };
