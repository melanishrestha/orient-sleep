"""Fetch only the original static artwork locally for the authorized prototype.
Nothing from the live store is executed. This directory stays out of git."""
import re,subprocess
from pathlib import Path
out=Path(__file__).resolve().parents[1]/'public'/'media'
out.mkdir(exist_ok=True)
def get(path):
    return subprocess.check_output(['curl','-q','--fail','--silent','--show-error','--max-time','30','--max-filesize','6000000','https://orionsleep.com/'+path])
if not (out/'wordmark.svg').exists():
    data=get('').decode('utf8')
    source=data.split('data-nx-wordmark',1)[1].split('</svg>',1)[0]
    paths=re.findall(' d="([ MCLQZVHAmlqvzsca0-9.,-]+)"',source)
    if not paths: raise ValueError('Site mark unavailable')
    (out/'wordmark.svg').write_text('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 126 48">'+''.join('<path fill="#201f1e" d="'+d+'"/>' for d in paths)+'</svg>')
for name,url in {
    'display.woff2':'t/23/assets/PPMuseum-Regular.woff2?v=106933904369827114921793904783',
    'body.woff2':'t/23/assets/PPMori-Regular.woff2?v=145937359450093548751793904781',
    'hero.webp':'files/D_P1_cbce61f0-ed87-4e78-b453-7b7669627db4.webp?v=1796409499&width=2880',
    'test.jpg':'files/s1_pdp_hero_1e9699ab-a98f-4783-a24b-4bc8bc18a896.png?v=1780644522&width=520',
    'system.webp':'files/s2_hero_queen.webp?v=1785348898&width=520'
}.items():
    if not (out/name).exists():
        raw=get('cdn/shop/'+url)
        if not raw.startswith((b'wOF2',b'RIFF',b'\xff\xd8',b'\x89PNG')):raise ValueError('Unexpected format for '+name)
        (out/name).write_bytes(raw)
