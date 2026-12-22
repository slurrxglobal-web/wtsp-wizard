/**
 * AntiBanGuard - Safety, human emulation, proxy rotation, and jitter controls for multi-session operations.
 */

export class AntiBanGuard {
  /**
   * Generates a random delay between min and max milliseconds.
   * @param {number} minMs - Minimum delay in ms (default: 1000)
   * @param {number} maxMs - Maximum delay in ms (default: 3000)
   * @returns {Promise<number>} Resolves with elapsed delay in ms
   */
  static async jitter(minMs = 1000, maxMs = 3000) {
    const delay = Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
    await new Promise((resolve) => setTimeout(resolve, delay));
    return delay;
  }

  /**
   * Parses Spintax syntax e.g. "{Hello|Hi|Hey} {friend|bro|there}"
   * and returns a randomized string output.
   * @param {string} text - Spintax template
   * @returns {string} Processed randomized text
   */
  static parseSpintax(text) {
    if (!text || typeof text !== 'string') return '';
    const spintaxRegex = /\{([^{}]+)\}/g;
    let result = text;

    while (spintaxRegex.test(result)) {
      result = result.replace(spintaxRegex, (match, choices) => {
        const options = choices.split('|');
        return options[Math.floor(Math.random() * options.length)].trim();
      });
    }

    return result;
  }

  /**
   * Formats a raw number or string into a valid WhatsApp JID.
   * Rejects malformed strings, alphabets, or empty strings.
   * @param {string} target - Target phone number or JID
   * @returns {string|null} Valid WhatsApp JID or null if invalid
   */
  static sanitizeTarget(target) {
    if (!target || typeof target !== 'string') return null;
    const cleaned = target.trim();
    if (!cleaned) return null;

    // Group JID: digits-digits@g.us or digits@g.us
    if (cleaned.endsWith('@g.us')) {
      const prefix = cleaned.replace('@g.us', '');
      if (/^[0-9-]+$/.test(prefix)) {
        return cleaned;
      }
      return null;
    }

    // Direct WhatsApp User JID: digits@s.whatsapp.net
    if (cleaned.endsWith('@s.whatsapp.net')) {
      const prefix = cleaned.replace('@s.whatsapp.net', '');
      if (/^\d{7,15}$/.test(prefix)) {
        return cleaned;
      }
      return null;
    }

    // Raw Phone number: extract digits (international numbers are 7-15 digits)
    const digitsOnly = cleaned.replace(/\D/g, '');
    if (digitsOnly.length >= 7 && digitsOnly.length <= 15) {
      return `${digitsOnly}@s.whatsapp.net`;
    }

    return null;
  }

  /**
   * Proxy rotation: picks a random proxy from the provided list.
   * @param {Array<string>} proxyList - Array of proxy URLs e.g. ['socks5://1.2.3.4:1080', 'http://5.6.7.8:3128']
   * @returns {string|null} A randomly selected proxy or null if list is empty
   */
  static getRandomProxy(proxyList = []) {
    if (!proxyList || proxyList.length === 0) return null;
    return proxyList[Math.floor(Math.random() * proxyList.length)];
  }

  /**
   * Warm-up schedule: returns a recommended daily message limit
   * based on how many days old the account is.
   * Day 1: 5, Day 2: 15, Day 3: 30, Day 4: 50, Day 5+: 100+
   * @param {number} accountAgeDays - How many days since the account was first used
   * @returns {{ maxMessages: number, minDelay: number, maxDelay: number }}
   */
  static getWarmUpLimits(accountAgeDays = 1) {
    const day = Math.max(1, Math.floor(accountAgeDays));
    if (day <= 1) return { maxMessages: 5,   minDelay: 8000, maxDelay: 15000 };
    if (day <= 2) return { maxMessages: 15,  minDelay: 5000, maxDelay: 10000 };
    if (day <= 3) return { maxMessages: 30,  minDelay: 3000, maxDelay: 8000 };
    if (day <= 4) return { maxMessages: 50,  minDelay: 2000, maxDelay: 5000 };
    return             { maxMessages: 100, minDelay: 1000, maxDelay: 3000 };
  }

  /**
   * Simulates human-like typing speed (characters per second with variance).
   * @param {number} textLength - Length of the message to type
   * @returns {number} Estimated typing duration in ms
   */
  static estimateTypingDuration(textLength) {
    // Average human types 4-6 chars/sec with variance
    const baseSpeed = 4 + Math.random() * 2; // 4-6 chars/sec
    const baseDuration = (textLength / baseSpeed) * 1000;
    const variance = baseDuration * (0.1 + Math.random() * 0.2); // 10-30% variance
    return Math.round(baseDuration + variance);
  }
}
