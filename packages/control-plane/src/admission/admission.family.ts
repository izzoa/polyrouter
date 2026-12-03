import { admissionProfileOf, type AdmissionFamily } from '@polyrouter/data-plane';
import { deriveProviderFamily } from '@polyrouter/shared/server';

/** DI token of the function that maps a provider row's base URL to its admission family
 * (add-batch-admission-limits, design D16). */
export const BATCH_ADMISSION_FAMILY_OF = 'polyrouter:batch-admission-family-of';

/**
 * Which admission family a provider row belongs to, or null when it has none. The heal has no
 * adapter and decrypts no credential, so it reads a family off the row's endpoint. It is a function
 * behind a token so the e2e harness, whose stub providers share ONE host and are told apart by a
 * URL suffix, can substitute its own rule.
 */
export type AdmissionFamilyOf = (baseUrl: string) => AdmissionFamily | null;

/**
 * The production rule: the billing family the endpoint's host maps to (`deriveProviderFamily`, the
 * same host map the batch factory selects its seam by), narrowed to the families that have an
 * admission profile. A host that maps to a family with no batch seam, or to none, has no profile
 * and so no holds to heal.
 */
export const admissionFamilyOfHost: AdmissionFamilyOf = (baseUrl) => {
  const family = deriveProviderFamily(baseUrl);
  return family === null ? null : (admissionProfileOf(family)?.family ?? null);
};
