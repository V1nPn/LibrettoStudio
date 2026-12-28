#!/usr/bin/env python3
"""Локальний статичний сервер для розробки та перевірки на телефоні.

На відміну від `python -m http.server`:
- слухає всі інтерфейси (0.0.0.0), тож доступний і з локального браузера, і з LAN;
- забороняє кешування (Cache-Control: no-store), щоб браузер не змішував старі
  та нові ES-модулі після правок.

Використання:
    python3 authoring/tools/serve.py [port] [host]
    python3 authoring/tools/serve.py 8765 0.0.0.0
"""
import functools
import http.server
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
        self.send_header('Pragma', 'no-cache')
        self.send_header('Expires', '0')
        super().end_headers()

    def send_head(self):
        # Окремі модулі можуть змінюватися під час роботи над проєктом.
        if 'If-Modified-Since' in self.headers:
            del self.headers['If-Modified-Since']
        if 'If-None-Match' in self.headers:
            del self.headers['If-None-Match']
        return super().send_head()


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    host = sys.argv[2] if len(sys.argv) > 2 else '0.0.0.0'
    handler = functools.partial(NoCacheHandler, directory=ROOT)
    with Server((host, port), handler) as httpd:
        print(f'Libretto Studio: http://127.0.0.1:{port}/ (і http://<LAN-IP>:{port}/)')
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == '__main__':
    main()
