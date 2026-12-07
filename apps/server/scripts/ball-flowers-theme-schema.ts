const url="https://forms.yandex.ru/cloud/6b1476feff846534ab8cc8d3/?iframe=1";
const response=await fetch(url,{signal:AbortSignal.timeout(15000)});
const html=await response.text();
const scripts=[...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi)].map(m=>new URL(m[1],url).href).filter(u=>new URL(u).protocol==="https:");
console.log(JSON.stringify({status:response.status,scripts}));
const terms=["formBackground","pageBackground","backgroundOpacity","styles.custom","styles?.custom","formOpacity","SurveyStyles","formBackgroundColor","questionColor","buttonColor","form_background","page_background"];
await Promise.all(scripts.filter(u=>/yandex|yastatic/.test(new URL(u).hostname)).slice(0,20).map(async u=>{
 try{
  const r=await fetch(u,{signal:AbortSignal.timeout(15000)});if(!r.ok)return;
  const s=await r.text();if(s.length>12000000)return;
  for(const term of terms){let i=s.indexOf(term);if(i>=0)console.log(JSON.stringify({file:u.split("/").pop(),term,context:s.slice(Math.max(0,i-150),i+350)}));}
 }catch(e){console.log({file:u.split("/").pop(),error:String(e).slice(0,120)});}
}));
