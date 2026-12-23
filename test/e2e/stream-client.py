import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import secrets
import statistics
import socket
import threading
import time
from urllib.parse import urlparse

import requests
from websockets.sync.client import connect

parser = argparse.ArgumentParser()
parser.add_argument('mode', choices=['mixed', 'recovery'])
parser.add_argument('base')
parser.add_argument('--source', required=True)
parser.add_argument('--resolve-once', action='store_true', help='Resolve the public hostname once for a controlled transport test; TLS still verifies the hostname.')
parser.add_argument('--start-at', type=float, default=0)
parser.add_argument('--ws', type=int, default=3)
parser.add_argument('--sse', type=int, default=3)
parser.add_argument('--http', type=int, default=8)
args = parser.parse_args()
base = args.base.rstrip('/')
ws_url = 'wss://' + urlparse(base).netloc + '/ws'
headers = {}
if args.resolve_once:
    hostname = urlparse(base).hostname
    system_resolve = socket.getaddrinfo
    started = time.perf_counter()
    endpoint = system_resolve(hostname, 443, family=socket.AF_INET, type=socket.SOCK_STREAM)[0][4][0]
    print(f'DNS resolution: {(time.perf_counter()-started)*1000:.1f} ms', flush=True)
    # Limit the override to this test process and the target hostname. The URL,
    # HTTP Host, TLS SNI, and certificate validation continue to use hostname.
    def resolve_target(address, port, *positional, **options):
        return system_resolve(endpoint if address == hostname else address, port, *positional, **options)
    socket.getaddrinfo = resolve_target


def http_session():
    session = requests.Session()
    session.trust_env = False
    session.headers.update(headers)
    return session


def socket_client():
    return connect(ws_url, additional_headers=headers, proxy=None, compression=None, open_timeout=6, close_timeout=1, ping_interval=None, max_size=16384)


def echo(ws, value):
    start = time.perf_counter()
    ws.send(json.dumps(value))
    response = json.loads(ws.recv(timeout=4))
    if response['type'] != 'echo' or response['value'] != value:
        raise AssertionError('WebSocket echo mismatch')
    return response, (time.perf_counter() - start) * 1000


def sse_events(response):
    response.raise_for_status()
    if not response.headers.get('Content-Type', '').startswith('text/event-stream'):
        raise AssertionError('SSE content type mismatch')
    for line in response.iter_lines(chunk_size=1):
        if line.startswith(b'data: '):
            yield json.loads(line[6:]), time.perf_counter()


def ws_worker(index, ready, go):
    name = f'{args.source}-ws-{index}'
    rtts = []
    largest_active = 0
    with socket_client() as ws:
        hello = json.loads(ws.recv(timeout=4))
        assert hello['type'] == 'hello'
        ready.set()
        assert go.wait(20), 'mixed start timeout'
        for seq in range(6):
            reply, rtt = echo(ws, {'client': name, 'seq': seq, 'nonce': secrets.token_hex(4)})
            assert reply['connectionId'] == hello['connectionId']
            rtts.append(rtt)
            largest_active = max(largest_active, reply['active']['ws'])
            time.sleep(.35)
        payload = secrets.token_bytes(512)
        ws.send(payload)
        assert ws.recv(timeout=4) == payload, 'binary echo mismatch'
        assert ws.ping(secrets.token_bytes(8)).wait(4), 'pong timeout'
        return {'client': name, 'connectionId': hello['connectionId'], 'instance': hello['instance'], 'text_echoes': len(rtts), 'binary_echo': True, 'pong': True, 'median_rtt_ms': round(statistics.median(rtts), 1), 'max_active_ws': largest_active}


def sse_worker(index, ready):
    arrival = []
    events = []
    with http_session() as session:
        with session.get(base+'/events', timeout=(6, 8), stream=True) as response:
            for event, when in sse_events(response):
                events.append(event)
                arrival.append(when)
                if len(events) == 1: ready.set()
    assert [event['index'] for event in events] == list(range(1, 13)), 'SSE event missing or reordered'
    assert len({event['streamId'] for event in events}) == 1
    gaps = [(b-a)*1000 for a,b in zip(arrival,arrival[1:])]
    progressive = sum(gap >= 150 for gap in gaps)
    assert (arrival[-1]-arrival[0]) >= 4.3 and progressive >= 8, f'SSE appears buffered: {gaps}'
    return {'client': f'{args.source}-sse-{index}', 'streamId': events[0]['streamId'], 'instance': events[0]['instance'], 'events': len(events), 'median_gap_ms': round(statistics.median(gaps), 1), 'min_gap_ms': round(min(gaps), 1), 'max_gap_ms': round(max(gaps), 1), 'progressive_intervals': progressive, 'duration_ms': round((arrival[-1]-arrival[0])*1000, 1), 'max_active_sse': max(event['active']['sse'] for event in events)}


def delayed_request(index, barrier):
    with http_session() as session:
        barrier.wait(15)
        start = time.perf_counter()
        result = session.get(base+'/api/public/delay', params={'client': f'{args.source}-{index}'}, timeout=15)
        elapsed = (time.perf_counter()-start)*1000
        result.raise_for_status()
        data = result.json()
        assert data['ended']-data['started'] >= data['delayMs']-25
        return {**data, 'elapsed_ms': round(elapsed, 1), 'client': f'{args.source}-{index}'}


def mixed():
    if args.start_at > time.time():
        time.sleep(args.start_at-time.time())
    go = threading.Event()
    ws_events = [threading.Event() for _ in range(args.ws)]
    sse_events_ready = [threading.Event() for _ in range(args.sse)]
    with ThreadPoolExecutor(max_workers=args.ws+args.sse+args.http) as pool:
        ws_futures = [pool.submit(ws_worker, index, ready, go) for index, ready in enumerate(ws_events)]
        sse_futures = [pool.submit(sse_worker, index, ready) for index, ready in enumerate(sse_events_ready)]
        try:
            for ready, future in zip(ws_events+sse_events_ready, ws_futures+sse_futures):
                if not ready.wait(16):
                    if future.done(): future.result()
                    raise RuntimeError('stream readiness timeout')
            print('MIXED_READY', args.source, flush=True)
            barrier = threading.Barrier(args.http)
            start = time.perf_counter()
            http_futures = [pool.submit(delayed_request, i, barrier) for i in range(args.http)]
            go.set()
            http_results = [future.result() for future in http_futures]
            wall_ms = round((time.perf_counter()-start)*1000, 1)
            ws_results = [future.result() for future in ws_futures]
            sse_results = [future.result() for future in sse_futures]
        finally:
            go.set()
    assert len({data['requestId'] for data in http_results}) == args.http
    assert len({data['connectionId'] for data in ws_results}) == args.ws
    assert len({data['streamId'] for data in sse_results}) == args.sse
    assert len({data['instance'] for data in http_results+ws_results+sse_results}) == 1
    print(json.dumps({'scenario':'mixed','source':args.source,'http_wall_ms':wall_ms,'http':http_results,'ws':ws_results,'sse':sse_results}), flush=True)


class RecoveryTracker:
    def __init__(self):
        self.start = time.perf_counter()
        self.lock = threading.Lock()
        self.ready = threading.Event()
        self.recovered = threading.Event()
        self.initial = {}
        self.last = {}
        self.lost = {}
        self.restored = {}

    def ms(self):
        return round((time.perf_counter()-self.start)*1000, 1)

    def success(self, protocol, data, identifier):
        with self.lock:
            now = self.ms()
            identity = (data['instance'], data[identifier])
            if protocol not in self.initial:
                self.initial[protocol] = identity
                print('UP', protocol, flush=True)
                if len(self.initial) == 3: self.ready.set()
            if protocol in self.lost and protocol not in self.restored:
                previous = self.initial[protocol]
                if previous[0] != identity[0] or previous[1] == identity[1]:
                    raise AssertionError(f'{protocol}: expected same backend and new connection/request')
                self.restored[protocol] = {'first_failure_ms':self.lost[protocol]['failure_ms'], 'last_success_ms':self.lost[protocol]['last_success_ms'], 'recovered_ms':now, 'gap_ms':round(now-self.lost[protocol]['last_success_ms'],1), 'new_id':True}
                print('RECOVERED', protocol, json.dumps(self.restored[protocol]), flush=True)
                if len(self.restored)==3: self.recovered.set()
            self.last[protocol] = now

    def failure(self, protocol, error):
        with self.lock:
            if protocol in self.initial and protocol not in self.lost:
                self.lost[protocol] = {'failure_ms':self.ms(), 'last_success_ms':self.last[protocol], 'error':type(error).__name__}
                print('DOWN', protocol, json.dumps(self.lost[protocol]), flush=True)


def recovery():
    stop = threading.Event()
    tracker = RecoveryTracker()

    def http_monitor():
        while not stop.is_set():
            try:
                with http_session() as session:
                    response = session.get(base+'/api/public/status', timeout=(3, 3))
                    response.raise_for_status()
                    tracker.success('HTTP', response.json(), 'requestId')
            except Exception as error: tracker.failure('HTTP', error)
            stop.wait(.6)

    def ws_monitor():
        while not stop.is_set():
            try:
                with socket_client() as ws:
                    hello = json.loads(ws.recv(timeout=3))
                    while not stop.is_set():
                        data, _ = echo(ws, {'recovery': secrets.token_hex(6)})
                        assert data['connectionId']==hello['connectionId']
                        tracker.success('WebSocket', data, 'connectionId')
                        stop.wait(.4)
            except Exception as error: tracker.failure('WebSocket', error)
            stop.wait(.6)

    def sse_monitor():
        while not stop.is_set():
            try:
                with http_session() as session:
                    with session.get(base+'/events?monitor=1', stream=True, timeout=(4, 3)) as response:
                        for event, _ in sse_events(response):
                            tracker.success('SSE', event, 'streamId')
                            if stop.is_set(): return
                if not stop.is_set(): raise RuntimeError('SSE connection ended')
            except Exception as error: tracker.failure('SSE', error)
            stop.wait(.6)

    with ThreadPoolExecutor(max_workers=3) as pool:
        tasks = [pool.submit(monitor) for monitor in (http_monitor,ws_monitor,sse_monitor)]
        try:
            if not tracker.ready.wait(20): raise RuntimeError('recovery clients could not establish initial connections')
            print('RECOVERY_READY', flush=True)
            if not tracker.recovered.wait(100): raise RuntimeError('recovery timeout: '+json.dumps({'lost':tracker.lost,'restored':tracker.restored}))
            print(json.dumps({'scenario':'recovery','source':args.source,'results':tracker.restored}), flush=True)
        finally:
            stop.set()
        for task in tasks: task.result(timeout=12)


if args.mode == 'mixed': mixed()
else: recovery()
