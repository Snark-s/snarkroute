const url="https://yastatic-net.ru/s3/cloud/forms/static/freeze/js/index.6b25f26b.js";
const r=await fetch(url,{signal:AbortSignal.timeout(20000),redirect:"error"});
if(!r.ok)throw Error("Public asset: "+r.status);
const s=await r.text();
const terms=["f1=function","f2=function","f3=function","f5=function","$.QuestionTextColor="];
console.log(JSON.stringify({length:s.length}));
for(const term of terms){let i=-1;let n=0;while((i=s.indexOf(term,i+1))>=0&&n++<5)console.log(JSON.stringify({term,context:s.slice(Math.max(0,i-180),i+300)}));}
