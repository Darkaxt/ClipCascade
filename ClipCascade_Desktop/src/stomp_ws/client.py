import time
from threading import Thread, Event, current_thread

from .frame import Frame
import websocket
import logging

from core.constants import *

VERSIONS = "1.0,1.1"
INBOUND_HEARTBEAT_MS = 20000
DISCONNECT_JOIN_TIMEOUT_SECONDS = 10


class Client:

    def __init__(self, url, headers={}, on_close_callback=None, sslopt=None):

        self.url = url
        self._ws_sslopt = sslopt
        self.ws = websocket.WebSocketApp(self.url, headers)
        self.ws.on_open = self._on_open
        self.ws.on_message = self._on_message
        self.ws.on_error = self._on_error
        self.ws.on_close = self._on_close
        self.on_close_callback = on_close_callback

        self.opened = False

        self.connected = False

        self.counter = 0
        self.subscriptions = {}

        self._connectCallback = None
        self.errorCallback = None
        self._ready = Event()
        self._heartbeat_stop = Event()
        self._last_stomp_activity = None
        self._thread = None
        self._failure = None
        self._connect_headers = {}

    def _connect(self, timeout=0):
        def run():
            try:
                self.ws.run_forever(
                    sslopt=self._ws_sslopt or {}, ping_interval=20, ping_timeout=10
                )
            finally:
                self._heartbeat_stop.set()
                self.opened = False
                self.connected = False
                self._ready.set()
                if self.on_close_callback is not None:
                    self.on_close_callback()

        self._thread = Thread(target=run, daemon=True)
        self._thread.start()
        if not self._ready.wait(timeout / 1000 if timeout > 0 else None):
            self.disconnect()
            raise TimeoutError(f"STOMP handshake to {self.url} timed out")
        if not self.connected:
            raise ConnectionError(f"STOMP connection failed: {self._failure or 'socket closed'}")

    def _on_open(self, ws_app, *args):
        self.opened = True
        self._transmit("CONNECT", self._connect_headers)

    def _on_close(self, ws_app, *args):
        self.connected = False
        logging.debug("Whoops! Lost connection to " + self.ws.url)
        self._ready.set()

    def _on_error(self, ws_app, error, *args):
        self._failure = error
        self.connected = False
        self._ready.set()
        logging.debug(error)

    def _watch_inbound_heartbeat(self, period):
        # Allow a full interval of scheduling/network jitter. WebSocket PONGs
        # never update this timestamp; only STOMP data does.
        tolerance = 2 * period
        while not self._heartbeat_stop.is_set():
            remaining = tolerance - (time.monotonic() - self._last_stomp_activity)
            if remaining <= 0:
                logging.warning("Missed negotiated STOMP heartbeat; closing session")
                self.ws.close()
                return
            self._heartbeat_stop.wait(remaining)

    def _on_message(self, ws_app, message, *args):
        self._last_stomp_activity = time.monotonic()
        if message == "\n":  # If message is a newline, it's a heartbeat frame
            logging.debug("Received heartbeat frame")
            self.ws.send("\n")  # Send a heartbeat back to the server
            logging.debug("Sent heartbeat frame")
            return

        frame = Frame.unmarshall_single(message)
        # Frames carry credentials and clipboard content: log the command only.
        logging.debug("<<< " + str(frame.command))
        _results = []
        if frame.command == "CONNECTED":
            self.connected = True
            logging.debug("connected to server " + self.url)
            if self._connectCallback is not None:
                _results.append(self._connectCallback(frame))
            outgoing, _, _ = frame.headers.get("heart-beat", "0,0").partition(",")
            if outgoing.isdecimal() and len(outgoing) <= 10 and int(outgoing) > 0:
                Thread(target=self._watch_inbound_heartbeat,
                       args=(max(INBOUND_HEARTBEAT_MS, int(outgoing)) / 1000,),
                       daemon=True).start()
            self._ready.set()
        elif frame.command == "MESSAGE":

            subscription = frame.headers["subscription"]

            if subscription in self.subscriptions:
                onreceive = self.subscriptions[subscription]
                messageID = frame.headers["message-id"]

                def ack(headers):
                    if headers is None:
                        headers = {}
                    return self.ack(messageID, subscription, headers)

                def nack(headers):
                    if headers is None:
                        headers = {}
                    return self.nack(messageID, subscription, headers)

                frame.ack = ack
                frame.nack = nack

                _results.append(onreceive(frame))
            else:
                info = "Unhandled received MESSAGE: " + str(frame.command)
                logging.debug(info)
                _results.append(info)
        elif frame.command == "RECEIPT":
            pass
        elif frame.command == "ERROR":
            self._failure = frame.headers.get("message", "STOMP ERROR")
            self.connected = False
            self._ready.set()
            self.ws.close()
            if self.errorCallback is not None:
                _results.append(self.errorCallback(frame))
        else:
            info = "Unhandled received MESSAGE: " + frame.command
            logging.debug(info)
            _results.append(info)

        return _results

    def _transmit(self, command, headers, body=None):
        out = Frame.marshall(command, headers, body)
        logging.debug(">>> " + str(command))
        self.ws.send(out)

    def connect(
        self,
        login=None,
        passcode=None,
        headers=None,
        connectCallback=None,
        errorCallback=None,
        timeout=0,
    ):

        logging.debug("Opening web socket...")
        headers = headers if headers is not None else {}
        headers["host"] = self.url
        headers["accept-version"] = VERSIONS
        headers["heart-beat"] = f"0,{INBOUND_HEARTBEAT_MS}"

        if login is not None:
            headers["login"] = login
        if passcode is not None:
            headers["passcode"] = passcode

        self._connectCallback = connectCallback
        self.errorCallback = errorCallback
        self._connect_headers = headers
        self._connect(timeout)

    def disconnect(self, disconnectCallback=None, headers=None):
        if headers is None:
            headers = {}

        # self._transmit("DISCONNECT", headers) # comment this
        self._heartbeat_stop.set()
        self.ws.on_close = None
        self.on_close_callback = None
        self.ws.close()
        if self._thread is not None and self._thread is not current_thread():
            # Bounded: a socket that never closes must not hang the caller.
            self._thread.join(timeout=DISCONNECT_JOIN_TIMEOUT_SECONDS)
            if self._thread.is_alive():
                logging.warning(
                    "WebSocket thread did not stop within %ss",
                    DISCONNECT_JOIN_TIMEOUT_SECONDS,
                )
        self._clean_up()

        if disconnectCallback is not None:
            disconnectCallback()

    def _clean_up(self):
        self.connected = False

    def send(self, destination, headers=None, body=None):
        if headers is None:
            headers = {}
        if body is None:
            body = ""
        headers["destination"] = destination
        return self._transmit("SEND", headers, body)

    def subscribe(self, destination, callback=None, headers=None):
        if headers is None:
            headers = {}
        if "id" not in headers:
            headers["id"] = "sub-" + str(self.counter)
            self.counter += 1
        headers["destination"] = destination
        self.subscriptions[headers["id"]] = callback
        self._transmit("SUBSCRIBE", headers)

        def unsubscribe():
            self.unsubscribe(headers["id"])

        return headers["id"], unsubscribe

    def unsubscribe(self, id):
        del self.subscriptions[id]
        return self._transmit("UNSUBSCRIBE", {"id": id})

    def ack(self, message_id, subscription, headers):
        if headers is None:
            headers = {}
        headers["message-id"] = message_id
        headers["subscription"] = subscription
        return self._transmit("ACK", headers)

    def nack(self, message_id, subscription, headers):
        if headers is None:
            headers = {}
        headers["message-id"] = message_id
        headers["subscription"] = subscription
        return self._transmit("NACK", headers)
