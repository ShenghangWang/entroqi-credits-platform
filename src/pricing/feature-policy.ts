import { ForbiddenError } from '../domain/errors.js';

// This policy describes subscription coverage. Identity, resource ownership,
// export limits and release switches are still enforced by each product.
const atlas = {
  included: ['map', 'public-summary', 'personal-notes', 'study-export'],
  subscription: ['concept-details', 'research-download'],
};
const policies: Record<string, typeof atlas> = {
  simulation: {
    included: ['model-edit', 'basic-run', 'draft-recovery', 'project-export', 'csv-export'],
    subscription: ['scenario-comparison-zip'],
  },
  'atlas-simulation': atlas,
  'atlas-ai': atlas,
};

export function featurePolicy(application: string) {
  if (!Object.hasOwn(policies,application)) throw new ForbiddenError('Unconfigured application feature policy');
  const policy=policies[application]!;
  return { schemaVersion: 1, application, included:[...policy.included], subscription:[...policy.subscription] };
}

export function featureCoverage(access: {application:string;basis:string;entitled:boolean}) {
  const policy=featurePolicy(access.application);
  const covered=access.entitled && (access.basis==='paid'||access.basis==='trial');
  return {schemaVersion:policy.schemaVersion,application:policy.application,basis:covered?access.basis:'none',
    features:covered?[...policy.included,...policy.subscription]:policy.included};
}
