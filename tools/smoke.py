"""Manual, bounded QA for a deployed private demo. One Resend simulated email.
Run on the test Worker only. Enter project keys locally, never put them in git.
"""
import uuid, subprocess, json, os, sys, getpass, re
from urllib.parse import urlparse
root=os.environ['PUBLIC_ORIGIN']
assert re.fullmatch('https://[a-z0-9.-]+',root)
def ask(k):
    return getpass.getpass(k+': ') if sys.stdin.isatty() and not os.getenv("QA_CI") else input()
invite,key=ask('Invitation'),ask('Team key')
def send(data=None,admin=False,path='/api/flow',auth=True,status=200):
    # Do not print credentials, response bodies or personal records.
    assert re.fullmatch('[a-zA-Z0-9_-]+',invite) and re.fullmatch('[a-zA-Z0-9_-]+',key)
    cfg='header = "Origin: '+root+'"\n'
    if auth:cfg+='header = "Cookie: __Host-orient='+invite+'"\n'
    if admin:cfg+='header = "Authorization: Bearer '+key+'"\n'
    if data:cfg+='header = "Content-Type: application/json"\ndata = '+json.dumps(json.dumps(data))+'\n'
    s=subprocess.run(['curl','-qsS','--max-time','22','--config','-','-w','\\n%{http_code}',root+path],input=cfg,capture_output=True,text=True,check=True).stdout
    payload,code=s.rsplit('\n',1)
    if int(code)!=status:raise RuntimeError('Unexpected '+code+' at '+str((data or {}).get('action',path)))
    if status>=400:return
    return json.loads(payload)
if __name__=='__main__':
    from concurrent.futures import ThreadPoolExecutor
    send({'action':'report'},status=401)
    send(path='/api/config',auth=False,status=403)
    assert send(path='/api/config')['mail'],'Set up Resend first.'
    job=str(uuid.uuid4())
    def step(action,**data):return send(dict(action=action,id=job,**data))
    step('start',source='qa',campaign='provider simulation',ad='test-link',agree=True)
    for i,value in enumerate([2,1,3,2,1,3]):step('answer',index=i,value=value)
    address='delivered+orient-'+job[:8]+'@resend.dev'
    claim=step('claim',email=address,consent=True)
    print('Simulated address',address,'mail status',claim.get('delivery'),flush=True)
    assert claim.get('delivery')=='sent' and not claim['row'].get('code')
    if not sys.stdin.isatty():print('READY',flush=True)
    coupon=ask('Code sent to Resend test address')
    if not coupon:sys.exit()
    step('checkout')
    row=step('apply',code=coupon)['row']
    def place(n):return step('purchase',code=coupon)
    with ThreadPoolExecutor(2) as pool:
        pending=[pool.submit(place,i) for i in range(2)]
    successes=[p.result()['row'] for p in pending if not p.exception()]
    conflicts=[p for p in pending if '409' in str(p.exception())]
    assert len(successes)==len(conflicts)==1 and successes[0]['paid']==25-row['discount']
    reports=send({'action':'report'},True)['rows']
    record=next(r for r in reports if r['id']==job)
    assert record['email']==address and record['campaign']=='provider simulation' and record['paid']==successes[0]['paid']
    assert sum(e['type']=='purchase' for e in record['events'])==1
    print('PASS: confirmed unique order, deduplication, campaign and authorized timeline, amount',record['paid'])
