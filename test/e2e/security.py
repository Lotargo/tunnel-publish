import ipaddress
import json
from pathlib import Path
import socket
import ssl
import sys
from urllib.parse import urlparse
import requests

base = sys.argv[1].rstrip('/')
host = urlparse(base).hostname
token = Path(sys.argv[2]).read_text(encoding='utf-8').strip() if len(sys.argv)>2 else ''
session = requests.Session(); session.trust_env = False
passed = []
def check(name, condition):
    if not condition: raise AssertionError(name)
    passed.append(name); print('PASS', name, flush=True)
def call(path, **options):
    return session.request(options.pop('method','GET'),base+path,timeout=20,allow_redirects=False,**options)

context=ssl.create_default_context()
with socket.create_connection((host,443), timeout=15) as raw:
    with context.wrap_socket(raw, server_hostname=host) as tls:
        check('valid TLS certificate and TLS 1.3', tls.version()=='TLSv1.3')
response=call('/')
check('frontend route', response.status_code==200 and response.headers.get('X-Demo-Service')=='web' and 'TUNNEL PUBLISH' in response.text)
check('security response headers',response.headers.get('X-Content-Type-Options')=='nosniff')
response=call('/api/public/status')
check('API route',response.status_code==200 and response.json()['service']=='api')
first=response.json()
second=call('/api/public/status').json()
check('real API requests',first['instance']==second['instance'] and first['requestId']!=second['requestId'])
response=call('/api/public/data')
check('private vault through API',response.status_code==200 and response.json()['vault']['record']=='synthetic-demo')
for path in ('/admin','/admin/','/api/admin','/vault/ping','/state/identity.json','/api/private','/ping'):
    check(f'{path} denied',call(path).status_code==404)
check('protected service rejects anonymous',call('/api/public/protected').status_code==401)
check('protected service rejects wrong credential',call('/api/public/protected',headers={'Authorization':'Bearer invalid-test'}).status_code==401)
if token:
    response=call('/api/public/protected',headers={'Authorization':'Bearer '+token})
    check('application authorization survives proxy',response.status_code==200 and response.json()['protected'])
for forged in ('localhost','another-subdomain.invalid'):
    check(f'forged Host {forged} rejected',call('/api/public/status',headers={'Host':forged}).status_code==421)
response=call('/api/public/status',headers={
    'X-Forwarded-For':'203.0.113.66','X-Real-IP':'192.0.2.77','X-Forwarded-Proto':'http',
    'X-Forwarded-Host':'localhost','Forwarded':'for=127.0.0.1','X-Authenticated-User':'admin',
    'CF-Connecting-IP':'127.0.0.1','X-Original-URL':'/admin/'})
check('spoof request reaches intended API',response.status_code==200)
forwarded=response.json()['forwarding']
check('client IP derived from trusted PROXY header',ipaddress.ip_address(forwarded['ip']).is_global and forwarded['for']==forwarded['ip'] and forwarded['ip'] not in ('203.0.113.66','192.0.2.77'))
check('forwarding and identity headers replaced',forwarded['host']==host and forwarded['proto']=='https' and all(forwarded[k] is None for k in ('forwarded','authenticatedUser','cfIp','originalUrl')))
response=call('/api/public/echo',method='POST',data=b'x'*1024)
check('POST body reaches backend',response.status_code==200 and response.json()['bytes']==1024)
session.close()
print(json.dumps({'scenario':'security','passed':len(passed),'checks':passed}),flush=True)
