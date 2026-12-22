/** Mounted capabilities, distinct from retained role-policy permissions. */
export function backOfficeFeatures(){
 return {userProvisioningEnabled:false,staffProvisioningEnabled:false,policyEditingEnabled:false} as const;
}
