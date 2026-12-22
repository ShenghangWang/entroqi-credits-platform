export const reusableCreditsApplicationCatalog = [
 {code:'simulation',name:'AI Native Simulation Platform',status:'integrated' as string,functions:[]},
 {code:'atlas-simulation',name:'Computational Modeling and Simulation Atlas',status:'integrated' as string,functions:[]},
 {code:'atlas-ai',name:'Modern AI Atlas',status:'integrated' as string,functions:[]},
] as const
export function formatReusableCreditsApplicationName(value?: string | null) { return reusableCreditsApplicationCatalog.find(app=>app.code===value)?.name ?? value ?? '' }
