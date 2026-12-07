import zipfile,xml.etree.ElementTree as ET,re,urllib.request,urllib.parse
p=r"Y:\Процесс\Бал цветов\Сайт\Тестовые ссылки.xlsx"
links=[]
with zipfile.ZipFile(p) as z:
 for n in z.namelist():
  if n.endswith((".xml",".rels")):
   for node in ET.fromstring(z.read(n)).iter():
    for val in [node.text or "",*node.attrib.values()]:
     for v in re.findall(r'https://[^\s"<>]+',val):
      if urllib.parse.urlsplit(v).hostname=="forms.yandex.ru" and "6b1476feff846534ab8cc8d3" in v and v not in links:links.append(v)
u=urllib.parse.urlsplit(links[0])
for path in [u.path,u.path.replace("/cloud/","/cloud/u/",1),u.path.replace("/cloud/","/u/",1)]:
 for iframe in [False,True]:
  query=u.query+("&iframe=1&theme=light" if iframe else "")
  url=urllib.parse.urlunsplit((u.scheme,u.netloc,path,query,""))
  try:
   with urllib.request.urlopen(urllib.request.Request(url,headers={"User-Agent":"Mozilla/5.0","Referer":"https://immersiveball.ru/"}),timeout=10) as r:
    data=r.read(250000).decode("utf-8",errors="replace")
    end=urllib.parse.urlsplit(r.url)
    print(path,iframe,r.status,end.hostname,re.sub(r'[a-zA-Z0-9_-]{20,}',"ID",end.path),len(data),"title",re.findall(r'<title[^>]*>(.*?)</title>',data,re.I|re.S)[:1],"name_present","Бал цветов" in data)
  except Exception as e:print(path,iframe,type(e).__name__,getattr(e,"code",""))
