import zipfile, xml.etree.ElementTree as ET, re, html, subprocess, sys
from urllib.parse import urlsplit, urlunsplit, parse_qsl, urlencode
from pathlib import Path
src=Path(r"Y:\Процесс\Бал цветов\Сайт\Тестовые ссылки.xlsx")
survey="6b1476feff846534ab8cc8d3"
links=[]
with zipfile.ZipFile(src) as z:
    for n in z.namelist():
        if not n.endswith((".xml",".rels")): continue
        root=ET.fromstring(z.read(n))
        for node in root.iter():
            for val in [node.text or "", *node.attrib.values()]:
                for v in re.findall(r'https://[^\s"<>]+',val):
                    u=urlsplit(v)
                    if u.hostname=="forms.yandex.ru" and survey in u.path and v not in links: links.append(v)
if len(links)!=5:
    print("Unexpected link count:",len(links));sys.exit(1)
def embed(link):
    u=urlsplit(link)
    query=[(k,v) for k,v in parse_qsl(u.query,keep_blank_values=True) if k not in ("iframe","theme")]
    query.extend([("iframe","1"),("theme","light")])
    return html.escape(urlunsplit((u.scheme,u.netloc,u.path,urlencode(query),u.fragment)),quote=True)
buttons=" ".join('<a target="balltestform" style="display:inline-block;margin:4px;padding:10px 16px;border:1px solid currentColor;border-radius:6px;text-decoration:none" href="'+embed(v)+'">Тест '+str(i+1)+'</a>' for i,v in enumerate(links))
body='''<!-- wp:html -->
<div style="max-width:900px;margin:0 auto">
<p><strong>Закрытая тестовая регистрация.</strong> Используйте вымышленные имена, в поле контакта укажите «ТЕСТ». Никаких платежей.</p>
<p>Каждая из пяти кнопок открывает отдельный экземпляр одной и той же анкеты. После отправки выберите следующую.</p>
<div style="margin:12px 0">'''+buttons+'''</div>
<iframe name="balltestform" title="Тестовая форма регистрации на Бал цветов" src="'''+embed(links[0])+'''" width="100%" height="1600" frameborder="0" style="border:0;background:#fff;border-radius:10px"></iframe>
<script src="https://forms.yandex.ru/_static/embed.js"></script>
</div>
<!-- /wp:html -->'''
cmd="set -e; cd /home/s/sirano/immersivebal/public_html; if [ -n \"$(wp post list --post_type=page --post_status=any --name=ball-registration-test --format=ids)\" ]; then echo EXISTS; exit 1; fi; wp post create - --post_type=page --post_status=private --post_title='Тестовая регистрация на Бал цветов' --post_name=ball-registration-test --porcelain"
r=subprocess.run(["ssh","-o","BatchMode=yes","-o","ConnectTimeout=15","beget-wp",cmd],input=body.encode("utf-8"),stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=45)
out=r.stdout.decode("utf-8",errors="replace").strip()
if r.returncode!=0 or not re.fullmatch(r"\d+",out):
    print("WP_CREATE_FAILED",r.returncode, "existing" if "EXISTS" in out else "");sys.exit(2)
pid=out
check=subprocess.run(["ssh","-o","BatchMode=yes","beget-wp","cd /home/s/sirano/immersivebal/public_html && wp post get "+pid+" --fields=ID,post_name,post_status --format=json && wp eval 'echo substr_count(get_post("+pid+")->post_content,\"target=\\\"balltestform\\\"\"),PHP_EOL;'"],stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=30)
print("CREATED",pid,"verified",check.stdout.decode("utf-8",errors="replace").strip(), "exit",check.returncode)
