import json
import logging
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor, wait
from http.client import HTTPConnection, HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from ipaddress import IPv4Address
from pathlib import Path
from urllib.parse import urlsplit

PLUGIN = Path(__file__).with_name('20.js')


class Search:
    trackers = ('rutracker', 'rutor', 'tapochek', 'lostfilm')

    def __init__(self, host, port, *, public_host, timeout=18):
        self.public_host = public_host
        self.host, self.port, self.timeout = host, port, timeout
        self.pool = ThreadPoolExecutor(max_workers=8)
        self.lock = threading.Lock()
        self.busy = {}
        self.retry_at = {}

    def fetch(self, tracker, query):
        # The download links in results must point to Jackett, not the search endpoint.
        client = HTTPConnection(self.host, self.port, timeout=62)
        try:
            path = f'/api/v2.0/indexers/{tracker}/results?{query}'
            client.request('GET', path, headers={'Host': self.public_host})
            response = client.getresponse()
            if response.status in (401, 403):
                return 401, None
            if response.status != 200:
                return 502, None
            data = json.load(response)
            if (isinstance(data, dict) and isinstance(data.get('Results'), list)
                    and any(row.get('ID') == tracker and row.get('Status') == 2
                            for row in data.get('Indexers', []) if isinstance(row, dict))):
                return 200, data
            return 502, None
        except (OSError, HTTPException, ValueError, TypeError) as exc:
            logging.warning('%s: %s', tracker, type(exc).__name__)
            return 502, None
        finally:
            client.close()
            with self.lock:
                self.busy.pop((tracker, query), None)

    def run(self, query, tracker_id=None):
        trackers = (tracker_id,) if tracker_id else self.trackers
        start = time.monotonic()
        with self.lock:
            futures = {}
            for tracker in trackers:
                if self.retry_at.get(tracker, 0) > start:
                    continue
                key = (tracker, query)
                if key not in self.busy:
                    if sum(name == tracker for name, _ in self.busy) >= 2:
                        continue
                    self.busy[key] = self.pool.submit(self.fetch, tracker, query)
                futures[self.busy[key]] = tracker

        # Returning must not wait for slow workers to shut down.
        ready, pending = wait(futures, timeout=self.timeout)
        with self.lock:
            for job in pending:
                self.retry_at[futures[job]] = time.monotonic() + 60

        results, indexers = [], []
        failure = 503
        for job in futures:
            if job not in ready:
                continue
            status, data = job.result()
            if status == 401:
                failure = 401
            if data:
                results.extend(data['Results'])
                indexers.extend(data['Indexers'])
        responded = {i['ID'] for i in indexers}
        logging.info('%.2fs ready=%s skipped=%s results=%d', time.monotonic() - start,
                     sorted(responded), sorted(set(trackers) - responded), len(results))
        return (200 if indexers else failure), {'Results': results, 'Indexers': indexers}


class Handler(BaseHTTPRequestHandler):
    timeout = 25

    def log_message(self, *args):
        # BaseHTTPRequestHandler would record the API key in the query string.
        pass

    def do_GET(self):
        if self.client_address[0] not in self.server.allowed_clients:
            return self.send_error(403)
        url = urlsplit(self.path)
        path = url.path
        tracker_id = None
        if path.startswith('/part/'):
            tracker_id, _, suffix = path[6:].partition('/')
            path = '/' + suffix
            if tracker_id not in self.server.search.trackers:
                return self.send_error(404)
        if url.path == '/20.js':
            status, body, mime = 200, PLUGIN.read_bytes(), 'application/javascript'
        elif path == '/api/v2.0/indexers/all/results' and url.query:
            status, data = self.server.search.run(url.query, tracker_id)
            body, mime = json.dumps(data, ensure_ascii=False).encode(), 'application/json'
        else:
            return self.send_error(404)
        self.send_response(status)
        self.send_header('Content-Type', mime + '; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == '__main__':
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(message)s')
    with ThreadingHTTPServer(('', 9118), Handler) as server:
        server.allowed_clients = {'127.0.0.1', str(IPv4Address(os.environ['TV_IP']))}
        server.search = Search(os.environ.get('JACKETT_HOST', 'jackett'),
                               int(os.environ.get('JACKETT_PORT', '9117')),
                               public_host=os.environ['JACKETT_PUBLIC_HOST'])
        server.serve_forever()
