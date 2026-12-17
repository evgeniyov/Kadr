// Shared recording option presets and microphone enumeration for Recorder Panel and Settings.

export const RECORDING_FORMATS = [
  ['mp4', 'MP4'],
  ['webm', 'WebM'],
];

export const RECORDING_FPS = [
  [24, '24'],
  [30, '30'],
  [60, '60'],
];

export const RECORDING_QUALITIES = ['low', 'medium', 'high', 'max'];

export const RECORDING_COUNTDOWNS = [0, 3, 5, 10];

export async function enumerateMicrophones(overrideList = null) {
  try {
    const list = overrideList || (await navigator.mediaDevices.enumerateDevices());
    return list.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'communications');
  } catch {
    return [];
  }
}

export function formatMicrophoneOptions(devices, { defaultLabel, unnamedLabel, currentId = 'default', keepUnknownCurrent = false } = {}) {
  const opts = [];
  if (!devices.some((d) => d.deviceId === 'default')) opts.push(['default', defaultLabel]);
  let n = 0;
  for (const d of devices) {
    if (!d.deviceId) continue;
    let label = d.label;
    if (d.deviceId === 'default') {
      label = label ? `${defaultLabel} — ${label.replace(/^[^-–—]+[-–—]\s*/, '')}` : defaultLabel;
    } else if (!label) {
      label = unnamedLabel(++n);
    }
    opts.push([d.deviceId, label]);
  }
  if (keepUnknownCurrent && currentId && !opts.some(([v]) => v === currentId)) {
    opts.push([currentId, currentId.slice(0, 12)]);
  }
  return opts;
}
