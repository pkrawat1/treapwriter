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


def main():
    port = int(sys.argv[1])
    root = sys.argv[2]
    handler = functools.partial(QuietHandler, directory=root)
    with Server(('127.0.0.1', port), handler) as httpd:
        httpd.serve_forever()


if __name__ == '__main__':
    main()
