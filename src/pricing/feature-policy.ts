import { ForbiddenError } from '../domain/errors.js';
import type { OfferTerms } from './offer-terms.js';

// Each application still enforces identity, resource ownership and release switches.
interface FeaturePolicy {
  included: readonly string[];
  subscription: readonly string[];
  trial: readonly string[];
  legacy: readonly string[];
}

const atlasContent = ['concept-details', 'research-download'];
const atlas: FeaturePolicy = {
  included: ['map', 'public-summary', 'personal-notes', 'study-export'],
  subscription: atlasContent,
  trial: atlasContent,
  legacy: atlasContent,
};
const policies: Record<string, FeaturePolicy> = {
  simulation: {
    included: ['model-edit', 'basic-run', 'draft-recovery', 'project-export', 'csv-export'],
    subscription: ['scenario-comparison-zip'],
    trial: [],
    legacy: [],
  },
  'atlas-simulation': atlas,
  'atlas-ai': atlas,
};

export function featurePolicy(application: string) {
  if (!Object.hasOwn(policies, application)) throw new ForbiddenError('Unconfigured application feature policy');
  const policy = policies[application]!;
  return {
    schemaVersion: 1, application, included: [...policy.included], subscription: [...policy.subscription],
    trial: [...policy.trial], legacy: [...policy.legacy],
  };
}

interface CurrentAccess {
  application: string;
  basis: string;
  entitled: boolean;
  grant: { terms: OfferTerms } | null;
}

export function featureCoverage(access: CurrentAccess) {
  const policy = featurePolicy(access.application);
  const features = policy.included;
  let basis = 'none';
  if (access.entitled && access.basis === 'paid' && access.grant) {
    const terms = access.grant.terms;
    if (terms.schemaVersion === 2 && terms.model === 'subscription') {
      basis = 'paid';
      features.push(...policy.subscription);
    } else if (terms.schemaVersion === 1 && (terms.model === 'monthly' || terms.model === 'version_license')) {
      basis = 'paid';
      features.push(...policy.legacy);
    }
  } else if (access.entitled && access.basis === 'complimentary') {
    basis = 'complimentary';
    features.push(...policy.subscription);
  } else if (access.entitled && access.basis === 'trial') {
    basis = 'trial';
    features.push(...policy.trial);
  }
  return { schemaVersion: policy.schemaVersion, application: policy.application, basis, features };
}
