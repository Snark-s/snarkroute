const r=await fetch("https://yastatic-net.ru/s3/cloud/forms/static/freeze/css/index.54e8d721.css",{signal:AbortSignal.timeout(15000)});
if(!r.ok)throw Error(String(r.status));const s=await r.text();
const rules=s.match(/[^{}]+\{[^{}]*\}/g)??[];
for(const x of rules.filter(x=>/--custom-(bg-color|page-bg-color|form-opacity|bg-gradient|question-text-color|brand-color|input-background-color)/.test(x)))console.log(x.slice(0,7000));
