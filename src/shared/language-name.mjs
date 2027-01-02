// Language name in the UI language: 'de' → 'немецкий' / 'German'.
export function languageNameIn(uiLang, code) {
  if (!code) return '';
  // Chinese is told apart by its script, not by a region.
  const id = { zh: 'zh-Hans', 'zh-TW': 'zh-Hant' }[code] || code;
  return new Intl.DisplayNames([uiLang], { type: 'language', languageDisplay: 'standard' }).of(id) || code;
}
