"""Static server for the e2e run: http.server with a deeper listen queue.

Chrome fetches the demo's ES modules over many parallel connections, which
overflows http.server's default backlog of 5 on macOS and resets some of
them, so a module fails to load at random.
"""
import functools
import http.server
import socketserver
import sys


class Server(http.server.ThreadingHTTPServer):
    request_queue_size = 128
    daemon_threads = True

    # http.server looks up its own host name here, which nothing uses and which
    # takes half a minute on a computer whose name service does not answer.
    def server_bind(self):
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]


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


def claim(ports, handler):
    for port in ports:
        try:
            return Server(('127.0.0.1', port), handler)
        except OSError:
            continue
    sys.exit(f'no free port in {ports}')


# With a third argument the port may be a range such as 8750-8799. The first
# one that binds is written to that file: a caller that probed for a free port
# itself could race another run and end up testing that run's checkout.
def main():
    first, _, last = sys.argv[1].partition('-')
    handler = functools.partial(QuietHandler, directory=sys.argv[2])
    with claim(range(int(first), int(last or first) + 1), handler) as httpd:
        if len(sys.argv) > 3:
            with open(sys.argv[3], 'w') as f:
                f.write(f'{httpd.server_address[1]}\n')
        httpd.serve_forever()


if __name__ == '__main__':
    main()
