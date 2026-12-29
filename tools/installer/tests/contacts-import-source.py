"""A synthetic HTTPS CardDAV server for PRD 0055 on an installation: one account with one address book. Run by
contacts-migration-update.sh. It answers on 9456 and records each request in /source/requests, so the test can prove
that nothing arrived before the operator allowed it, and that Contacts only read. Port 9455 answers plain HTTP, to
measure whether a workload's network reaches this address at all. Port 9457 is never approved; a connection to it is
recorded as UNLISTED. /source/mode makes the server misbehave. No real server or person is involved."""
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ssl
import threading
import time
from xml.sax.saxutils import escape

BASIC = "Basic " + base64.b64encode(b"source-user:fixture-secret-password").decode()
# A valid 1x1 PNG. The server sends it although Contacts does not ask for photographs, as some servers do.
PHOTO = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
CARDS = {f"/dav/books/family/{key}.vcf": f"BEGIN:VCARD\r\nVERSION:3.0\r\nUID:import-{key}\r\nFN:Import {name}\r\n"
         f"N:{name};Import;;;\r\nEMAIL;TYPE=HOME:{key}@import.invalid\r\nCATEGORIES:{groups}\r\n"
         f"PHOTO;ENCODING=b;TYPE=PNG:{PHOTO}\r\nEND:VCARD\r\n"
         for key, name, groups in (("one", "One", "Family"), ("two", "Two", "Family,Chess club"))}


def part(path, properties):
    return (f"<d:response><d:href>{path}</d:href><d:propstat><d:prop>{properties}</d:prop>"
            "<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>")


class Source(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def reply(self, status, content="", headers=()):
        content = content.encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/xml; charset=utf-8")
        self.send_header("Content-Length", str(len(content)))
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(content)

    def broken_off(self, content):
        """Announces all of the content, sends half of it and closes the connection."""
        content = content.encode()
        self.send_response(207)
        self.send_header("Content-Type", "application/xml; charset=utf-8")
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content[:len(content) // 2])
        self.close_connection = True

    def answer(self):
        try:
            with open("/source/mode") as file:
                mode = file.read().strip()
        except FileNotFoundError:
            mode = ""
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
        with open("/source/requests", "a") as log:
            log.write(f"{self.command} {self.path}\n")
        if self.headers.get("Authorization") != BASIC or mode == "withdrawn":
            return self.reply(401, headers=[("WWW-Authenticate", 'Basic realm="source"')])
        book = "<d:resourcetype><d:collection/><c:addressbook/></d:resourcetype><d:displayname>Family book</d:displayname>"
        parts = None
        if self.command == "PROPFIND" and self.path == "/.well-known/carddav":
            return self.reply(301, headers=[("Location", "/dav/")])
        if self.command == "PROPFIND" and self.path == "/dav/":
            parts = [part("/dav/", "<d:resourcetype><d:collection/></d:resourcetype><d:current-user-principal>"
                          "<d:href>/dav/principal/</d:href></d:current-user-principal>")]
        elif self.command == "PROPFIND" and self.path == "/dav/principal/":
            parts = [part("/dav/principal/", "<d:resourcetype/><c:addressbook-home-set><d:href>/dav/books/</d:href>"
                          "</c:addressbook-home-set>")]
        elif self.command == "PROPFIND" and self.path == "/dav/books/":
            parts = [part("/dav/books/", "<d:resourcetype><d:collection/></d:resourcetype>"), part("/dav/books/family/", book)]
        elif self.command == "PROPFIND" and self.path == "/dav/books/family/":
            parts = [part("/dav/books/family/", book)]
            if self.headers.get("Depth") != "0":
                parts += [part(card, '<d:resourcetype/><d:getetag>"1"</d:getetag>') for card in CARDS]
        elif self.command == "REPORT" and self.path == "/dav/books/family/" and "addressbook-multiget" in body:
            parts = [part(card, f"<c:address-data>{escape(text, {chr(13): '&#13;'})}</c:address-data>")
                     for card, text in CARDS.items() if card in body and not (mode == "partial" and card.endswith("/two.vcf"))]
            if mode == "hang":
                time.sleep(20)
        if parts is None:
            return self.reply(404)
        content = ('<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:carddav">'
                   + "".join(parts) + "</d:multistatus>")
        if self.command == "REPORT" and mode == "broken":
            return self.broken_off(content)
        self.reply(207, content)

    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = do_PROPFIND = do_PROPPATCH = do_REPORT = do_MKCOL = answer

    def log_message(self, *args):
        pass


class Reachable(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"import source")

    def log_message(self, *args):
        pass


class Unlisted(Reachable):
    def setup(self):
        with open("/source/requests", "a") as log:
            log.write("UNLISTED\n")
        super().setup()


tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
tls.load_cert_chain("/source/tls.crt", "/source/tls.key")
server = ThreadingHTTPServer(("0.0.0.0", 9456), Source)
server.socket = tls.wrap_socket(server.socket, server_side=True)
threading.Thread(target=server.serve_forever, daemon=True).start()
threading.Thread(target=ThreadingHTTPServer(("0.0.0.0", 9457), Unlisted).serve_forever, daemon=True).start()
ThreadingHTTPServer(("0.0.0.0", 9455), Reachable).serve_forever()
