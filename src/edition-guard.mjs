export const FREE_FEATURES = Object.freeze([
  'stats.basic',
]);

export const PREMIUM_ONLY_FEATURES = Object.freeze([
  'stats.webhooks',
]);

export const PREMIUM_FEATURES = Object.freeze([
  ...FREE_FEATURES,
  ...PREMIUM_ONLY_FEATURES,
]);

/**
 * EditionGuard controls feature availability across free and premium editions.
 * Compatible with Dynast.io License API feature names (`stats.basic`, `stats.webhooks`).
 */
export class EditionGuard {
  /**
   * @param {object} [options]
   * @param {'free'|'premium'} [options.edition='free']
   * @param {string[]} [options.features]
   */
  constructor(options = {}) {
    const edition = String(options.edition || 'free').trim().toLowerCase();
    this.edition = edition === 'premium' ? 'premium' : 'free';
    this.featureSet = new Set(
      this.edition === 'premium' ? PREMIUM_FEATURES : FREE_FEATURES,
    );

    if (Array.isArray(options.features)) {
      for (const feat of options.features) {
        const trimmed = String(feat || '').trim();
        if (trimmed) {
          this.featureSet.add(trimmed);
        }
      }
    }
  }

  /**
   * @param {string} feature
   * @returns {boolean}
   */
  hasFeature(feature) {
    return this.featureSet.has(feature);
  }

  /**
   * @param {string} feature
   */
  assertFeature(feature) {
    if (!this.hasFeature(feature)) {
      const err = new Error(`Feature "${feature}" requires premium edition`);
      err.code = 'FEATURE_LOCKED';
      err.feature = feature;
      err.requiredEdition = 'premium';
      throw err;
    }
  }

  /**
   * @returns {{ edition: string, features: string[] }}
   */
  getStatus() {
    return {
      edition: this.edition,
      features: [...this.featureSet],
    };
  }
}
