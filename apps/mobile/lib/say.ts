/**
 * The app's words outside a component (stores, alerts): i18next's one shared
 * instance, which lib/i18n.ts sets up at launch.
 */
import i18next from "i18next";

export const tCommon = (key: string, options?: Record<string, unknown>): string =>
  // Not set up yet: the key, rather than a save that fails over its wording.
  // eslint-disable-next-line import/no-named-as-default-member -- the shared instance, not a fresh getFixedT
  i18next.isInitialized ? (i18next.getFixedT(null, "common")(key, options ?? {}) as string) : key;
