"""Static server for the e2e run: http.server with a deeper listen queue.

Chrome fetches the demo's ES modules over many parallel connections, which
overflows http.server's default backlog of 5 on macOS and resets some of
them, so a module fails to load at random.
"""
import functools
import http.server
import sys


class Server(http.server.ThreadingHTTPServer):
    request_queue_size = 128
    daemon_threads = True


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    # Plain http.server sends no cache headers, so browsers apply a heuristic
    # freshness window and keep serving a stale wasm pkg or module after a
    # rebuild. no-cache keeps conditional requests (304s) but never reuses a
    # copy unvalidated. For manual demo runs use the same server:
    #   python3 web/e2e/serve.py 8000 web
    def end_headers(self):
        self.send_header('Cache-Control', 'no-cache')
        super().end_headers()


def main():
    port = int(sys.argv[1])
    root = sys.argv[2]
    handler = functools.partial(QuietHandler, directory=root)
    with Server(('127.0.0.1', port), handler) as httpd:
        httpd.serve_forever()


if __name__ == '__main__':
    main()
