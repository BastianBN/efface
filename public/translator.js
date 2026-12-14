const COUNTRY_TO_LANG = Object.freeze({
  FR: 'fr', BE: 'fr', MC: 'fr', LU: 'fr', CH: 'fr', SN: 'fr', CI: 'fr',
  US: 'en', GB: 'en', CA: 'en', AU: 'en', NZ: 'en', IE: 'en', SG: 'en', ZA: 'en', NG: 'en', KE: 'en',
  DE: 'de', AT: 'de', LI: 'de',
  ES: 'es', MX: 'es', AR: 'es', CO: 'es', CL: 'es', PE: 'es', VE: 'es', EC: 'es', UY: 'es', PY: 'es', BO: 'es', CR: 'es', PA: 'es', DO: 'es', GT: 'es',
  PT: 'pt', BR: 'pt', AO: 'pt', MZ: 'pt',
  IT: 'it', SM: 'it',
  NL: 'nl',
  JP: 'ja',
  KR: 'ko',
  CN: 'zh', TW: 'zh-Hant', HK: 'zh-Hant',
  RU: 'ru', BY: 'ru',
  UA: 'uk',
  PL: 'pl',
  TR: 'tr',
  SA: 'ar', EG: 'ar', MA: 'ar', DZ: 'ar', TN: 'ar', AE: 'ar', QA: 'ar', KW: 'ar', JO: 'ar', LB: 'ar', IQ: 'ar', OM: 'ar',
  SE: 'sv',
  NO: 'nb',
  DK: 'da',
  FI: 'fi',
  IS: 'is',
  GR: 'el', CY: 'el',
  CZ: 'cs',
  SK: 'sk',
  RO: 'ro', MD: 'ro',
  HU: 'hu',
  BG: 'bg',
  HR: 'hr',
  RS: 'sr',
  SI: 'sl',
  LT: 'lt',
  LV: 'lv',
  EE: 'et',
  VN: 'vi',
  TH: 'th',
  ID: 'id',
  MY: 'ms',
  PH: 'tl',
  IN: 'hi',
  PK: 'ur',
  BD: 'bn',
  IR: 'fa',
  IL: 'he',
});

const langDisplayNames = new Intl.DisplayNames(['en'], { type: 'language' });

export function getBrowserFallbackLanguage() {
  const raw = typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en';
  const base = raw.split('-')[0].toLowerCase();
  return /^[a-z]{2}$/.test(base) ? base : 'en';
}

export function getLanguageForCountry(countryCode) {
  const normalized = typeof countryCode === 'string' ? countryCode.trim().toUpperCase() : '';
  const code = COUNTRY_TO_LANG[normalized] || getBrowserFallbackLanguage();
  let name = code.toUpperCase();
  try {
    name = langDisplayNames.of(code) || name;
  } catch {
    // Keep code fallback
  }
  return { code, name };
}

function baseLang(tag) {
  return typeof tag === 'string' ? tag.split('-')[0].toLowerCase() : '';
}

function isEssentiallySame(a, b) {
  const norm = (s) => s.trim().toLowerCase().replace(/\s+/g, ' ');
  return norm(a) === norm(b);
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('TIMEOUT')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/**
 * Privacy-first message translator:
 *   1. Uses the browser's built-in on-device Translator + LanguageDetector API when available
 *      (100% local on device, zero network calls, full E2EE preserved).
 *   2. Falls back to Efface's optional transient /api/translate endpoint ONLY if configured
 *      on the server (DEEPL_API_KEY or LIBRETRANSLATE_URL).
 */
export class MessageTranslator {
  constructor() {
    this.localTranslators = new Map(); // "src->tgt" -> Translator instance
    this.detectorPromise = null;
  }

  hasLocalEngine() {
    return Boolean(
      typeof globalThis.Translator === 'function' &&
      typeof globalThis.Translator.create === 'function'
    );
  }

  hasAnyEngine(serverTranslateAvailable) {
    return this.hasLocalEngine() || Boolean(serverTranslateAvailable);
  }

  async #detectLocalLanguage(text) {
    if (
      typeof globalThis.LanguageDetector !== 'function' ||
      typeof globalThis.LanguageDetector.create !== 'function'
    ) {
      return null;
    }

    try {
      if (!this.detectorPromise) {
        const availability = typeof globalThis.LanguageDetector.availability === 'function'
          ? await withTimeout(globalThis.LanguageDetector.availability(), 2500)
          : 'available';
        if (availability !== 'available') return null;
        this.detectorPromise = withTimeout(globalThis.LanguageDetector.create(), 4000);
      }
      const detector = await this.detectorPromise;
      const results = await withTimeout(detector.detect(text), 2500);
      const top = Array.isArray(results) ? results[0] : null;
      if (top && typeof top.detectedLanguage === 'string' && top.confidence >= 0.5) {
        return top.detectedLanguage;
      }
    } catch {
      this.detectorPromise = null;
    }
    return null;
  }

  async #translateLocally({ text, targetLang, peerCountryCode, allowDownload = false }) {
    if (!this.hasLocalEngine()) return null;

    const targetBase = baseLang(targetLang);
    const detected = await this.#detectLocalLanguage(text);
    if (detected && baseLang(detected) === targetBase) {
      return { skippedSameLang: true };
    }

    const peerLang = peerCountryCode && COUNTRY_TO_LANG[peerCountryCode.toUpperCase()]
      ? COUNTRY_TO_LANG[peerCountryCode.toUpperCase()]
      : null;

    let sourceLang = null;
    if (detected && baseLang(detected) !== targetBase && detected !== 'und') {
      sourceLang = detected;
    } else if (peerLang && baseLang(peerLang) !== targetBase) {
      sourceLang = peerLang;
    } else if (targetBase !== 'en') {
      sourceLang = 'en';
    }

    if (!sourceLang || baseLang(sourceLang) === targetBase) {
      return { skippedSameLang: true };
    }

    const pairKey = `${sourceLang}->${targetLang}`;
    try {
      let instance = this.localTranslators.get(pairKey);
      if (!instance) {
        let status = 'available';
        if (typeof globalThis.Translator.availability === 'function') {
          status = await withTimeout(
            globalThis.Translator.availability({
              sourceLanguage: sourceLang,
              targetLanguage: targetLang,
            }),
            2500
          );
        }
        if (status === 'unavailable') return null;
        if (status !== 'available' && !allowDownload) {
          // Downloading a new language pack requires a user click gesture in Chrome
          return { needsUserActivation: true };
        }
        instance = await withTimeout(
          globalThis.Translator.create({
            sourceLanguage: sourceLang,
            targetLanguage: targetLang,
          }),
          8000
        );
        this.localTranslators.set(pairKey, instance);
      }

      const translated = await withTimeout(instance.translate(text), 5000);
      if (typeof translated !== 'string' || !translated.trim()) return null;
      if (isEssentiallySame(text, translated)) {
        return { skippedSameLang: true };
      }
      return { text: translated.trim(), engine: 'local', sourceLang };
    } catch {
      this.localTranslators.delete(pairKey);
      return null;
    }
  }

  async #translateViaServer({ text, targetLang, peerCountryCode }) {
    const targetBase = baseLang(targetLang);
    const peerLang = peerCountryCode && COUNTRY_TO_LANG[peerCountryCode.toUpperCase()]
      ? COUNTRY_TO_LANG[peerCountryCode.toUpperCase()]
      : null;

    // For very short phrases (< 18 chars) where auto-detect can struggle, hint the stranger's flag language
    const sourceLang = text.length < 18 && peerLang && baseLang(peerLang) !== targetBase
      ? peerLang
      : 'auto';

    const res = await fetch('/api/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      credentials: 'omit',
      body: JSON.stringify({ text, targetLang, sourceLang }),
    });
    if (!res.ok) return null;

    const data = await res.json();
    if (typeof data?.translatedText !== 'string' || !data.translatedText.trim()) {
      return null;
    }
    if (
      (data.detectedSourceLang && baseLang(data.detectedSourceLang) === targetBase) ||
      isEssentiallySame(text, data.translatedText)
    ) {
      return { skippedSameLang: true };
    }
    return {
      text: data.translatedText.trim(),
      engine: 'server',
      sourceLang: data.detectedSourceLang || sourceLang,
    };
  }

  async translate({ text, targetLang, peerCountryCode, serverTranslateAvailable, allowDownload = false }) {
    if (!text || !targetLang) return null;

    // 1. Always prefer 100% local on-device translation first
    const localResult = await this.#translateLocally({
      text,
      targetLang,
      peerCountryCode,
      allowDownload,
    });
    if (localResult && !localResult.needsUserActivation) return localResult;

    // 2. Optional server relay fallback when configured by the host
    if (serverTranslateAvailable) {
      try {
        const serverResult = await this.#translateViaServer({ text, targetLang, peerCountryCode });
        if (serverResult) return serverResult;
      } catch {
        return null;
      }
    }

    if (localResult?.needsUserActivation) {
      return localResult;
    }
    return { unavailable: true };
  }

  clear() {
    for (const instance of this.localTranslators.values()) {
      if (typeof instance?.destroy === 'function') {
        try {
          instance.destroy();
        } catch {
          // Ignore cleanup errors
        }
      }
    }
    this.localTranslators.clear();
  }
}
