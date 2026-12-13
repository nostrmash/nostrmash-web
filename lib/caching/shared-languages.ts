// Other valid language variants remain available through uncached reads.
const sharedLanguage = new Set(["en", "de", "es", "fr", "ja", "pt", "it", "ru", "zh"]);

export function isSharedLanguage(value: string) {
  return sharedLanguage.has(value);
}
