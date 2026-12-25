import json
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import urlopen

import search


class Tracker(BaseHTTPRequestHandler):
    def do_GET(self):
        tracker = self.path.split('/')[4]
        if 'apikey=test&Query=test&Category[]=2000' not in self.path:
            self.send_error(401)
            return
        if tracker == 'slow':
            self.server.processing.set()
            self.server.release.wait(3)
        if tracker == 'stuck':
            self.server.release.wait(3)
        if tracker == 'forbidden':
            self.send_error(403)
            return
        if tracker == 'broken':
            self.send_error(502)
            return
        row = {'ID': tracker, 'Status': 1 if tracker == 'failed' else 2}
        items = [] if tracker == 'empty' else [{'TrackerId': tracker, 'Link': self.headers['Host']}]
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps({'Indexers': [row], 'Results': items}).encode())

    def log_message(self, *args):
        pass


class SearchTest(unittest.TestCase):
    def start(self, handler):
        service = ThreadingHTTPServer(('127.0.0.1', 0), handler)
        self.addCleanup(service.server_close)
        self.addCleanup(service.shutdown)
        threading.Thread(target=service.serve_forever, args=(0.03,), daemon=True).start()
        return service

    def setUp(self):
        upstream = self.start(Tracker)
        self.upstream = upstream
        upstream.release = threading.Event()
        upstream.processing = threading.Event()
        self.addCleanup(upstream.release.set)
        server = self.start(search.Handler)
        self.server = server
        server.allowed_clients = {'127.0.0.1'}
        server.search = search.Search('127.0.0.1', upstream.server_port,
                                      public_host='downloads.example.org:9917', timeout=0.25)
        self.search = server.search
        self.base = f'http://127.0.0.1:{server.server_port}'
        self.url = self.base + '/api/v2.0/indexers/all/results?apikey=test&Query=test&Category[]=2000'

    def request(self, url):
        with urlopen(url, timeout=1) as response:
            return json.load(response)

    def test_hung_and_failed_trackers_do_not_hide_two_good_results(self):
        self.search.trackers = ('stuck', 'ok', 'broken', 'failed', 'ok2')
        for limit in (0.7, 0.2):
            start = time.monotonic()
            data = self.request(self.url)
            self.assertLess(time.monotonic() - start, limit)
            self.assertEqual({r['TrackerId'] for r in data['Results']}, {'ok','ok2'})
            self.assertEqual(data['Results'][0]['Link'], 'downloads.example.org:9917')

    def test_one_forbidden_tracker_does_not_discard_valid_results(self):
        self.search.trackers = ('ok', 'forbidden')
        self.assertEqual(self.request(self.url)['Results'][0]['TrackerId'], 'ok')

    def test_empty_tracker_is_success(self):
        self.search.trackers = ('empty', 'failed')
        self.assertEqual(self.request(self.url)['Results'], [])

    def test_invalid_key_and_unrelated_paths_are_rejected(self):
        for url, code in [(self.url.replace('apikey=test','apikey=bad'), 401),
                          (self.base+'/UI/Dashboard', 404)]:
            with self.assertRaises(HTTPError) as err:
                self.request(url)
            err.exception.close()
            self.assertEqual(err.exception.code, code)

    def test_total_failure_is_not_a_successful_empty_result(self):
        self.search.trackers = ('failed', 'broken')
        with self.assertRaises(HTTPError) as err:
            self.request(self.url)
        err.exception.close()
        self.assertEqual(err.exception.code, 503)

    def test_repeat_while_in_flight_still_returns_results(self):
        self.search.trackers = ('slow',)
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(2) as pool:
            first = pool.submit(self.request, self.url)
            self.assertTrue(self.upstream.processing.wait(0.4))
            threading.Timer(0.05, self.upstream.release.set).start()
            self.assertEqual(self.request(self.url), first.result())

    def test_individual_tracker_does_not_wait_for_other_trackers(self):
        self.search.trackers = ('stuck', 'only')
        page = self.url.replace('/api/', '/part/only/api/')
        start = time.monotonic()
        self.assertEqual(self.request(page)['Results'], [
            {'TrackerId': 'only', 'Link': 'downloads.example.org:9917'}
        ])
        self.assertLess(time.monotonic() - start, 0.2)

    def test_unknown_tracker_is_not_forwarded(self):
        with self.assertRaises(HTTPError) as err:
            self.request(self.url.replace('/api/', '/part/other/api/'))
        err.exception.close()
        self.assertEqual(err.exception.code, 404)

    def test_slow_individual_tracker_does_not_block_the_next_query(self):
        self.search.trackers = ('stuck', 'ok')
        with self.assertRaises(HTTPError) as err:
            self.request(self.url.replace('/api/', '/part/stuck/api/'))
        err.exception.close()
        self.assertEqual(err.exception.code, 503)
        start = time.monotonic()
        self.assertEqual(len(self.request(self.url)['Results']), 1)
        self.assertLess(time.monotonic() - start, 0.2)


    def test_access_restricted_to_configured_clients(self):
        self.server.allowed_clients = {'192.0.2.20'}
        for url in (self.base + '/20.js', self.url):
            with self.assertRaises(HTTPError) as err:
                self.request(url)
            err.exception.close()
            self.assertEqual(err.exception.code, 403)
