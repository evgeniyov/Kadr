import { el, getSettings, setSettings, t } from '../../../shared/ui.js';
import { RECORDING_RESOLUTIONS, recordingResolution } from './encoding.mjs';

export function resolutionSelect() {
  const current = recordingResolution(getSettings().recording.resolution);
  return el(
    'select.input.sm#recording-resolution',
    {
      'aria-label': t('recorder.options.resolution'),
      title: t('recorder.options.resolutionHint'),
      onchange: (e) => setSettings({ recording: { resolution: recordingResolution(e.target.value) } }),
    },
    RECORDING_RESOLUTIONS.map((p) =>
      el('option', { value: String(p), selected: p === current }, p === 'original' ? t('recorder.editor.sizeOriginal') : `${p}p`),
    ),
  );
}
