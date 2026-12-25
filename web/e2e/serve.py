"""Static server for the e2e run: http.server with a deeper listen queue and
connections that stay open.

Chrome fetches the demo's ES modules over parallel connections, which can
overflow http.server's default backlog of 5 on macOS and reset some of them,
so a module fails to load at random.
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


# No inline script or style, no eval and nothing from another host. The core
# is WebAssembly, which a page has to allow by name.
STRICT_CSP = (
    "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; "
    "img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'"
)


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    # http.server's own HTTP/1.0 takes a new connection for each of a page's
    # 113 files. A socket filter, such as a VPN client installs, has to let
    # each one through, which took up to 3 s on a busy Mac, so now and then a
    # page did not load within Playwright's 30 s.
    protocol_version = 'HTTP/1.1'
    # The headers and the body are written apart, and on a connection that
    # stays open the second would wait for the first to be acknowledged.
    disable_nagle_algorithm = True

    def log_message(self, *args):
        pass

    # Plain http.server sends no cache headers, so browsers apply a heuristic
    # freshness window and keep serving a stale wasm pkg or module after a
    # rebuild. no-cache keeps conditional requests (304s) but never reuses a
    # copy unvalidated. For manual demo runs use the same server:
    #   python3 web/e2e/serve.py 8000 web
    def end_headers(self):
        self.send_header('Cache-Control', 'no-cache')
        # A page asked for with ?csp=strict comes with the policy of a host
        # that lets nothing in but its own files (test_csp.py).
        if 'csp=strict' in self.path.partition('?')[2]:
            self.send_header('Content-Security-Policy', STRICT_CSP)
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
