/**
 * Portable recipe contracts, NOT a second task/model registry.
 * Runtime capability is advertised by the existing SnarkCompute status probe.
 * Actual execution, quotas and admission belong to AgentOps.
 */
export const PORTABLE_RECIPES = {
 "image-lab/v1": {operation:"image_lab",inputLimit:8*1024*1024,outputLimit:8*1024*1024,cpuSeconds:25,ramMiB:512,local:true},
 "video-proxy/v1": {operation:"video_proxy",inputLimit:64*1024*1024,outputLimit:8*1024*1024,cpuSeconds:25,ramMiB:512,local:true},
} as const;
export type PortableRecipeId=keyof typeof PORTABLE_RECIPES;
export type PlacementRequest={recipe:PortableRecipeId;requested:"auto"|"cloud"|"local";allowCloudTransfer:boolean;cloudReady:boolean;cloudMaxBytes?:number;inputBytes:number;computeHeavy:boolean;localFreeMiB?:number;localBusy:boolean;cloudBusy?:boolean};
export type PlacementDecision={node:"local"|"cloud"|"unavailable";reason:string};
export function choosePortablePlacement(r:PlacementRequest):PlacementDecision{
 const contract=PORTABLE_RECIPES[r.recipe];
 if(r.requested==="local")return {node:"local",reason:"Выбран локальный узел"};
 const localOrUnavailable=(reason:string):PlacementDecision=>({node:r.requested==="cloud"?"unavailable":"local",reason});
 if(!r.allowCloudTransfer)return localOrUnavailable("Отправка выбранного файла не разрешена");
 if(!Number.isSafeInteger(r.inputBytes)||r.inputBytes<1||r.inputBytes>Math.min(contract.inputLimit,r.cloudMaxBytes??contract.inputLimit))return localOrUnavailable("Размер входа превышает предел облачного рецепта");
 if(!r.cloudReady)return localOrUnavailable("Бесплатный облачный рецепт сейчас недоступен");
 if(r.requested==="cloud")return {node:"cloud",reason:"Явно выбран облачный узел"};
 if(r.cloudBusy)return {node:"local",reason:"Облачный узел занят"};
 const pressure=r.localFreeMiB!==undefined&&r.localFreeMiB<4096;
 if(r.computeHeavy&&(r.localBusy||pressure))return {node:"cloud",reason:"Освобождаем занятый локальный CPU/RAM"};
 return {node:"local",reason:"Локальное выполнение выгоднее с учётом передачи данных"};
}
export function advertisedPortableRecipes(operations:unknown){
 const set=new Set(Array.isArray(operations)?operations.filter(x=>typeof x==="string"):[]);
 return Object.entries(PORTABLE_RECIPES).map(([id,recipe])=>({id,...recipe,cloudAdvertised:set.has(recipe.operation)}));
}
