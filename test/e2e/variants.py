import argparse
import ipaddress
import json
from pathlib import Path
import socket
import ssl
from urllib.parse import urlparse

import requests

parser = argparse.ArgumentParser(description='Verify direct and Traefik Tunnel Publish routes.')
parser.add_argument('mode', choices=['direct', 'traefik'])
parser.add_argument('frontend')
parser.add_argument('api')
parser.add_argument('token_file', type=Path)
args = parser.parse_args()
frontend = args.frontend.rstrip('/')
api = args.api.rstrip('/')
token = args.token_file.read_text(encoding='utf-8').strip()
assert token, 'A nonempty synthetic demo token is required'
passed = []


def check(name, condition):
    if not condition:
        raise AssertionError(name)
    passed.append(name)
    print('PASS', name, flush=True)


def check_tls(base):
    host = urlparse(base).hostname
    assert host and urlparse(base).scheme == 'https'
    with socket.create_connection((host, 443), timeout=15) as raw:
        with ssl.create_default_context().wrap_socket(raw, server_hostname=host) as tls:
            check('trusted HTTPS certificate and TLS 1.3: ' + ('frontend' if base == frontend else 'api'),
                  tls.version() == 'TLSv1.3')


def call(session, path, *, base=api, method='GET', **kwargs):
    return session.request(method, base + path, timeout=20, allow_redirects=False, **kwargs)


check_tls(frontend)
if frontend != api:
    check_tls(api)

with requests.Session() as session:
    session.trust_env = False
    response = call(session, '/', base=frontend)
    check('frontend reaches web container', response.status_code == 200 and
          response.headers.get('X-Demo-Service') == 'web' and 'TUNNEL PUBLISH' in response.text)
    first = call(session, '/api/public/status').json()
    second = call(session, '/api/public/status').json()
    check('API reaches a separate application container',
          first['service'] == 'api' and first['instance'] == second['instance'] and
          first['requestId'] != second['requestId'])
    response = call(session, '/api/public/data')
    check('backend can reach isolated synthetic vault', response.status_code == 200 and
          response.json()['vault']['record'] == 'synthetic-demo')
    for path in ('/admin', '/admin/', '/vault/ping', '/state/identity.json', '/api/private', '/ping'):
        check(f'{path} returns 404', call(session, path).status_code == 404)
    check('anonymous protected call denied', call(session, '/api/public/protected').status_code == 401)
    check('wrong token denied', call(session, '/api/public/protected', headers={
        'Authorization': 'Bearer invalid-demo-token'}).status_code == 401)
    response = call(session, '/api/public/protected', headers={'Authorization': 'Bearer ' + token})
    check('correct application token accepted', response.status_code == 200 and response.json()['protected'])
    response = call(session, '/api/public/echo', method='POST', data=b'x' * 1024)
    check('POST reaches application', response.status_code == 200 and response.json()['bytes'] == 1024)

    spoof = {
        'X-Forwarded-For': '203.0.113.66',
        'X-Real-IP': '192.0.2.77',
        'X-Forwarded-Proto': 'http',
        'X-Forwarded-Host': 'localhost',
        'Forwarded': 'for=127.0.0.1',
        'X-Authenticated-User': 'admin',
        'CF-Connecting-IP': '127.0.0.1',
        'X-Original-URL': '/admin/',
    }
    response = call(session, '/api/public/status', headers=spoof)
    check('request with forged forwarding headers reaches application', response.status_code == 200)
    forwarding = response.json()['forwarding']
    if args.mode == 'traefik':
        check('gateway denies backend admin endpoint', call(session, '/api/admin').status_code == 404)
        for host in ('localhost', 'another-subdomain.invalid'):
            check('gateway rejects unlisted Host ' + host, call(session, '/api/public/status',
                  headers={'Host': host}).status_code in (404, 421))
        check('gateway sets response nosniff', response.headers.get('X-Content-Type-Options') == 'nosniff')
        check('gateway replaces client address', forwarding['ip'] is not None and
              ipaddress.ip_address(forwarding['ip']).is_global and
              forwarding['for'] == forwarding['ip'] and forwarding['ip'] not in
              (spoof['X-Real-IP'], spoof['X-Forwarded-For']))
        check('gateway sets public HTTPS and strips identity headers',
              forwarding['proto'] == 'https' and forwarding['host'] == urlparse(api).hostname and
              all(forwarding[key] is None for key in ('forwarded', 'authenticatedUser', 'cfIp', 'originalUrl')))
    else:
        response = call(session, '/api/admin')
        check('direct mode exposes intentionally unprotected synthetic admin route',
              response.status_code == 200 and response.json() == {'internal': True})
        check('frontend and API routes are independently published',
              frontend != api and call(session, '/api/public/status', base=frontend).status_code == 404)
        check('direct mode preserves untrusted HTTP headers for application policy',
              forwarding['ip'] == spoof['X-Real-IP'] and forwarding['for'] == spoof['X-Forwarded-For'] and
              forwarding['proto'] == spoof['X-Forwarded-Proto'] and
              forwarding['authenticatedUser'] == spoof['X-Authenticated-User'])
        response = call(session, '/api/public/status', headers={'Host': 'localhost'})
        check('direct mode leaves HTTP Host validation to the application',
              response.status_code == 200 and response.json()['forwarding']['host'] == 'localhost')

print(json.dumps({'scenario': 'variant-security', 'mode': args.mode, 'passed': len(passed)}), flush=True)
