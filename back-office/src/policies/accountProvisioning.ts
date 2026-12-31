export const reusableCreditsApplicationCatalog = [
 {code:'simulation',name:'仿真平台',status:'integrated' as string,functions:[]},
 {code:'atlas-simulation',name:'仿真图谱',status:'integrated' as string,functions:[]},
 {code:'atlas-ai',name:'现代 AI 图谱',status:'integrated' as string,functions:[]},
] as const
export function formatReusableCreditsApplicationName(value?: string | null) { return reusableCreditsApplicationCatalog.find(app=>app.code===value)?.name ?? value ?? '' }
