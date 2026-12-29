// Downloads the language packs that a translation has just missed.
import { kadr, t, getLang, languageName } from '../../shared/ui.js';

// missing: [{ code, size }] → 'немецкий (50 МБ), японский (47 МБ)'
export function describePacks(missing) {
  return missing.map(({ code, size }) => languageName(code) + (size ? ` (${t('translate.size', { n: Math.round(size / 1e6) })})` : '')).join(', ');
}

// onProgress(0…1) covers all packs. → true when every pack is ready.
export async function downloadPacks(missing, onProgress) {
  const parts = Object.fromEntries(missing.map(({ code }) => [code, 0]));
  const off = kadr.on('translation:progress', ({ code, progress }) => {
    if (!(code in parts) || progress == null) return;
    parts[code] = progress;
    onProgress(Object.values(parts).reduce((a, b) => a + b, 0) / missing.length);
  });
  try {
    const done = await Promise.all(missing.map(({ code }) => kadr.invoke('translation:download', code)));
    return done.every(Boolean);
  } finally {
    off?.();
  }
}

export const percent = (p) => new Intl.NumberFormat(getLang(), { style: 'percent' }).format(p);
