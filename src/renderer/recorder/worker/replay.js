import { kadr } from '../../../shared/ui.js';
import { even, h264Level, videoBitrate } from '../shared/encoding.mjs';
import { ReplayBuffer, REPLAY_KEY_INTERVAL_MS } from '../shared/replay-buffer.mjs';
import { replayMp4 } from '../shared/replay-mp4.mjs';

export function startReplay(params, testTrack) {
  const ring = new ReplayBuffer();
  let source;
  let reader;
  let encoder;
  let latest;
  let format;
  let configuring = false;
  let finished = false;
  let keyAt = -Infinity;
  let inputAt = -Infinity;
  let outputAt = performance.now();

  const report = (type, data) => kadr.invoke('recorder:worker-event', { type, sessionId: params.sessionId, ...data }).catch(() => {});

  function close() {
    if (finished) return;
    finished = true;
    clearInterval(timer);
    latest?.close();
    latest = null;
    if (encoder && encoder.state !== 'closed') encoder.close();
    reader?.cancel().catch(() => {});
    source?.stop();
  }

  function fail(error) {
    if (finished) return;
    close();
    report('replay-error', { message: error.message, unsupported: !!error.unsupported });
  }

  function output(chunk, metadata) {
    if (finished) return;
    outputAt = performance.now();
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    const key = chunk.type === 'key';
    const timestamp = Math.round(chunk.timestamp / 1000);
    if (!format.avcConfig) {
      if (!key || !metadata.decoderConfig?.description) {
        fail(new Error('AVC key frame or decoder configuration missing'));
        return;
      }
      format.avcConfig = new Uint8Array(metadata.decoderConfig.description);
      report('replay-ready');
    }
    ring.push({ timestamp, key, data });
  }

  function encode() {
    if (!encoder || !latest || encoder.encodeQueueSize >= 2) return;
    const timestamp = Math.round(performance.now());
    if (timestamp <= inputAt) return;
    const keyFrame = timestamp - keyAt >= REPLAY_KEY_INTERVAL_MS;
    const { x, y } = latest.visibleRect;
    const { width, height } = format;
    try {
      const frame = new VideoFrame(latest, { timestamp: timestamp * 1000, visibleRect: { x, y, width, height } });
      try { encoder.encode(frame, { keyFrame }); } finally { frame.close(); }
      inputAt = timestamp;
      if (keyFrame) keyAt = timestamp;
    } catch (error) {
      fail(error);
    }
  }

  async function configure() {
    configuring = true;
    try {
      const width = even(latest.visibleRect.width);
      const height = even(latest.visibleRect.height);
      const config = {
        codec: `avc1.6400${h264Level(width, height, params.fps)}`,
        width, height, framerate: params.fps,
        bitrate: Math.min(12e6, videoBitrate(width, height, params.fps)),
        hardwareAcceleration: 'prefer-hardware',
        latencyMode: 'realtime',
        avc: { format: 'avc' },
      };
      const support = await VideoEncoder.isConfigSupported(config);
      if (finished) return;
      if (!support.supported) throw Object.assign(new Error('hardware H.264 encoder unavailable'), { unsupported: true });
      format = { width, height };
      encoder = new VideoEncoder({ output, error: fail });
      encoder.configure(config);
      encode();
    } catch (error) {
      fail(error);
    }
  }

  function accept(frame) {
    if (finished) return frame.close();
    latest?.close();
    latest = frame;
    if (format && (even(frame.visibleRect.width) !== format.width || even(frame.visibleRect.height) !== format.height)) {
      fail(new Error('capture resolution changed'));
    } else if (encoder) {
      encode();
    } else if (!configuring) {
      configure();
    }
  }

  async function readTestFrames() {
    source = testTrack();
    reader = new MediaStreamTrackProcessor({ track: source, maxBufferSize: 1 }).readable.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        accept(value);
      }
      fail(new Error('capture ended'));
    } finally {
      reader.releaseLock();
    }
  }

  const timer = setInterval(() => {
    const now = performance.now();
    if (now - outputAt > 7000) fail(new Error('no encoded replay frames'));
    // ScreenCaptureKit sends no new image when nothing changes. Keep the final
    // image available as a key frame and let its MP4 sample span the quiet time.
    else if (now - inputAt >= REPLAY_KEY_INTERVAL_MS) encode();
  }, 100);

  window.addEventListener('beforeunload', close);
  kadr.on('recorder:cmd', ({ cmd, requestId }) => {
    if (cmd !== 'replay-save' || finished) return;
    try {
      const clip = ring.snapshot(Math.round(performance.now()));
      report('replay-file', { requestId, data: clip && replayMp4(clip, format) });
    } catch (error) {
      report('replay-file', { requestId, error: error.message });
    }
  });

  if (params.test) {
    window.replayStats = () => ({ bytes: ring.bytes, groups: ring.groups.length, keyAt });
    readTestFrames().catch(fail);
  } else {
    kadr.onVideoFrame(accept);
    report('replay-source');
  }
}
