import json
import logging
import time
from threading import Event, Lock, RLock, Thread, current_thread


from interfaces.ws_interface import WSInterface
from stomp_ws.client import Client
from stomp_ws.client_health import attach_client_health, report_clipboard_detected
from core.config import Config
from utils.cipher_manager import CipherManager
from clipboard.clipboard_manager import ClipboardManager
from utils.notification_manager import NotificationManager
from utils.connection_notifications import ConnectionNotifications
from utils.request_manager import RequestManager
from utils.ssl_helper import websocket_sslopt_for_config
from utils.activity_log import ActivityLog
from utils.clipboard_delivery import ClipboardDelivery
from utils.pending_clipboard import PendingClipboard
from core.constants import *

if PLATFORM == WINDOWS:
    import win32clipboard
    from clipboard.windows_access import ClipboardBusyError, ClipboardApplyCancelled

if PLATFORM.startswith(LINUX) and LINUX_USE_CLI_UI:
    from cli.tray import TaskbarPanel
else:
    from gui.tray import TaskbarPanel


class STOMPManager(WSInterface):
    def __init__(self, config: Config, is_login_phase=True, activity_log: ActivityLog = None):
        self.config = config
        self.activity_log = activity_log
        self.clipboard_manager = ClipboardManager(
            self.config,
            activity_log=self.activity_log,
            transport="P2S",
        )
        self.cipher_manager = CipherManager(self.config)
        self.notification_manager = NotificationManager(self.config)
        self.request_manager = RequestManager(self.config)
        self.sys_tray: TaskbarPanel = None
        self.connection_notifications = ConnectionNotifications(
            lambda **kwargs: self.notification_manager.notify(**kwargs),
            60 if PLATFORM == WINDOWS else 0,
        )
        self.is_login_phase = is_login_phase
        self.client = None
        self.delivery = ClipboardDelivery()
        self._clipboard_send_lock = Lock()
        self._pending_clipboard = PendingClipboard()
        self.clipboard_manager.detected_callback = lambda type_: report_clipboard_detected(self.client, type_)
        self.is_connected = False
        self.disconnected = False
        self.is_auto_reconnecting = False
        self._connect_lock = RLock()
        self._state_lock = Lock()
        self._reconnect_lock = Lock()
        self._reconnect_stop = Event()
        self._reconnect_needed = Event()
        self._reconnect_thread = None

    def set_tray_ref(self, sys_tray: TaskbarPanel):
        """
        Sets the system tray reference.
        """
        self.sys_tray = sys_tray
        self.clipboard_manager.set_tray_ref(sys_tray)

    def get_total_timeout(self):
        """
        Returns the total timeout value in milliseconds."""
        return (RECONNECT_WS_TIMER * 1000) + WEBSOCKET_TIMEOUT

    def get_stats(self):
        return None

    def _validate_saved_session_before_connect(self) -> tuple[bool, str]:
        session_result = self.request_manager.validate_session_result()
        if session_result.valid is False:
            msg = "Saved login no longer valid; please log in again"
            logging.error(
                "Saved login rejected before P2S websocket connect: %s",
                session_result.summary(),
            )
            self.disconnected = True
            self.is_auto_reconnecting = False
            self.is_connected = False
            self.config.data["cookie"] = None
            self.config.data["csrf_token"] = ""
            self.config.save()
            self.clipboard_manager.stop()
            self.connection_notifications.reset()
            if not self.is_login_phase:
                self.notification_manager.notify(
                    title=f"{APP_NAME}: Login Required",
                    message="Saved login no longer valid. Open ClipCascade and sign in again.",
                )
            return False, msg

        if session_result.valid is None:
            logging.warning(
                "Could not confirm saved login before P2S websocket connect; "
                "trying websocket anyway: %s",
                session_result.summary(),
            )

        return True, ""

    def connect(self) -> tuple[bool, str]:
        with self._connect_lock:
            if self.is_login_phase:
                self.disconnected = False
            elif self.disconnected:
                return False, "Websocket disconnected"
            result = self._connect_once()
        if not result[0] and not self.disconnected and not self.is_login_phase:
            self._start_reconnect()
        return result

    def _connect_once(self) -> tuple[bool, str]:
        try:
            if self.is_connected:
                return True, ""

            session_ok, msg = self._validate_saved_session_before_connect()
            if not session_ok:
                return False, msg

            if self.client is not None:
                self.client.disconnect()
            client = Client(
                self.config.data["websocket_url"],
                headers=self.request_manager.auth_headers(),
                on_close_callback=lambda: self._on_close(client),
                sslopt=websocket_sslopt_for_config(self.config),
            )
            self.client = client
            client.connect(
                timeout=WEBSOCKET_TIMEOUT,
                headers=self.request_manager.stomp_headers(),
                connectCallback=lambda _: self._subscribe(client),
            )
            if self.disconnected:
                client.disconnect()
                return False, "Websocket disconnected"

            # logging.info("Websocket connected")
            with self._state_lock:
                if not client.connected:
                    raise ConnectionError("WebSocket closed at STOMP handshake completion")
                self.is_connected = True
            self.is_auto_reconnecting = False
            self.connection_notifications.connected()

            # send event
            self.clipboard_manager.on_copy(self.send)
            return True, "Websocket connected"
        except Exception as e:
            self.is_connected = False
            if self.client is not None:
                self.client.disconnect()
            msg = f"Failed to connect websocket: {e}"
            logging.error(msg)
            return False, msg

    def _subscribe(self, client):
        with self._state_lock:
            if self.disconnected or self.client is not client:
                raise ConnectionError("Superseded STOMP handshake")
            self._pending_clipboard.cancel()
            self.delivery.reset()
            # This callback runs on the reader. Publish readiness before the
            # subscription can deliver, without waiting for connect() to return.
            self.is_connected = True
        try:
            client.subscribe(destination=SUBSCRIPTION_DESTINATION,
                             callback=lambda frame: self._receive(frame, client))
            client.subscribe(destination='/user/queue/clipboard-delivery',
                             callback=lambda frame: self._delivery_status(frame, client))
            attach_client_health(client, APP_VERSION)
        except Exception:
            self.is_connected = False
            raise

    def _on_close(self, client=None):
        with self._state_lock:
            if client is not None and client is not self.client:
                return
            self._pending_clipboard.cancel()
            self.is_connected = False
        # Auto Reconnect
        if not self.is_login_phase and not self.disconnected:
            self.is_auto_reconnecting = True
            self.connection_notifications.lost()
            self._start_reconnect()

    def _start_reconnect(self):
        with self._reconnect_lock:
            self._reconnect_needed.set()
            if self.disconnected or (self._reconnect_thread and self._reconnect_thread.is_alive()):
                return
            self._reconnect_stop.clear()
            self.is_auto_reconnecting = True

            def recover():
                # Protocol reconnect cadence; the event also wakes explicit disconnect.
                while True:
                    self._reconnect_needed.wait()
                    if self._reconnect_stop.wait(RECONNECT_WS_TIMER) or self.disconnected:
                        return
                    self._reconnect_needed.clear()
                    success, _ = self.connect()
                    if self.disconnected:
                        return
                    if not success:
                        self._reconnect_needed.set()

            self._reconnect_thread = Thread(target=recover, daemon=True)
            self._reconnect_thread.start()

    def is_resend_available(self) -> bool:
        return self.is_connected

    def resend_text(self, content: str) -> bool:
        if not self.is_resend_available() or not self.clipboard_manager.is_clipboard_size_within_limit(content, "text"):
            return False
        return self.send(content, "text", force=True)

    def send(self, payload: str, payload_type: str = "text", force=False):
        with self._clipboard_send_lock:
            return self._send_clipboard(payload, payload_type, force)

    def _send_clipboard(self, payload: str, payload_type: str, force):
        try:
            if self.is_connected:
                replay_text = payload if payload_type.lower() == "text" else None
                if not force and self.clipboard_manager.is_remote_clipboard_echo(payload):
                    self.append_activity('Local', payload_type, 'Ignored',
                                         ActivityLog.preview_payload(payload, payload_type),
                                         'Post-apply clipboard echo; no resend', replay_text=replay_text)
                    return False
                self._pending_clipboard.cancel()
                if force or not self.delivery.should_suppress(payload, payload_type):
                    preview = ActivityLog.preview_payload(payload, payload_type)
                    delivery_id, body = (None, None) if force else self.delivery.retry_body(payload, payload_type)
                    if body is None:
                        delivery_id = self.delivery.begin(payload, payload_type)
                        if self.config.data["cipher_enabled"]:
                            payload = CipherManager.encode_to_json_string(
                                **self.cipher_manager.encrypt(payload)
                            )
                        body = json.dumps({"payload": payload, "type": payload_type,
                                           "metadata": {"deliveryId": delivery_id}})
                        self.delivery.remember_body(body)
                    self.client.send(destination=SEND_DESTINATION, body=body)
                    if self.activity_log is not None and self.activity_log.has_delivery(delivery_id):
                        return True
                    self.append_activity(
                        "Local",
                        payload_type,
                        "Sent",
                        preview,
                        "Awaiting clipboard application ACK",
                        replay_text=replay_text,
                        delivery_id=delivery_id,
                    )
                    if self.activity_log is not None and self.delivery.is_acknowledged(delivery_id):
                        self.activity_log.mark_delivered(delivery_id)
                    return True
                else:
                    self.append_activity(
                        "Local",
                        payload_type,
                        "Ignored",
                        ActivityLog.preview_payload(payload, payload_type),
                        "Duplicate payload",
                        replay_text=replay_text,
                    )
        except Exception as e:
            logging.error(f"Failed to send data: {e}")
            self.append_activity("Local", payload_type, "Error", "", str(e))
        return False

    def _delivery_status(self, frame, client=None):
        try:
            message = json.loads(frame.body)
            with self._state_lock:
                if client is not None and (client is not self.client or not self.is_connected):
                    return
                if self.delivery.acknowledge(message) and self.activity_log is not None:
                    self.activity_log.mark_delivered(message['deliveryId'])
        except (ValueError, TypeError, AttributeError):
            logging.warning('Ignored malformed clipboard delivery state')

    def _ack_applied(self, client, metadata):
        client.send(destination='/app/clipboard-ack', body=json.dumps({
            'protocol': 1, 'ackType': 'clipboard_applied',
            'deliveryId': metadata['deliveryId'], 'sourceSessionId': metadata['sourceSessionId'],
        }))

    def _ack_current_apply(self, client, generation, key, fingerprint, metadata):
        with self._state_lock:
            if (not self.is_connected or self.client is not client
                    or not self._pending_clipboard.is_current(generation)):
                return
            self.delivery.mark_applied(key, fingerprint)
        self._ack_applied(client, metadata)

    def _defer_received(self, client, generation, key, sequence, payload, payload_type, metadata, acknowledged):
        self.append_activity('Remote', payload_type, 'Pending', '',
                             'Windows clipboard unavailable; waiting for access')

        def apply(cancelled):
            def superseded():
                return (cancelled() or not self.is_connected or self.client is not client
                        or win32clipboard.GetClipboardSequenceNumber() != sequence)
            try:
                applied = self.clipboard_manager.base64_to_clipboard(
                    payload, payload_type, access_options={
                        'wait_for_access': True, 'cancelled': superseded,
                    })
                if applied and acknowledged:
                    self._ack_current_apply(client, generation, key[:2], key[2], metadata)
            except ClipboardApplyCancelled:
                self.append_activity('Remote', payload_type, 'Superseded', '',
                                     'Pending application replaced by newer clipboard or connection state')
            except Exception as error:
                logging.error('Deferred clipboard application failed: %s', error)
                self.append_activity('Remote', payload_type, 'Error', '', str(error))

        self._pending_clipboard.defer(generation, key, apply)

    def _receive(self, frame: any, client=None) -> str:
        client = self.client if client is None else client
        try:
            if self.is_connected and self.client is client:
                body = json.loads(frame.body)
                payload = body["payload"]
                payload_type = body.get("type", "text")
                if self.config.data["cipher_enabled"]:
                    payload = self.cipher_manager.decrypt(
                        **CipherManager.decode_from_json_string(payload)
                    )

                preview = ActivityLog.preview_payload(payload, payload_type)
                metadata = body.get('metadata') or {}
                delivery_id = metadata.get('deliveryId')
                origin = metadata.get('sourceSessionId')
                acknowledged_protocol = (PLATFORM == WINDOWS
                                         and isinstance(delivery_id, str) and 0 < len(delivery_id) <= 64
                                         and isinstance(origin, str) and 0 < len(origin) <= 128)
                fingerprint = self.delivery.fingerprint(payload, payload_type)
                delivery_key = (origin, delivery_id)
                if acknowledged_protocol and self.delivery.was_applied(delivery_key, fingerprint):
                    if self.is_connected and self.client is client:
                        self._ack_applied(client, metadata)
                    return
                pending_key = (*delivery_key, fingerprint)
                if self._pending_clipboard.contains(pending_key):
                    return
                generation = self._pending_clipboard.cancel()
                sequence = win32clipboard.GetClipboardSequenceNumber() if PLATFORM == WINDOWS else 0
                replay_text = payload if payload_type.lower() == "text" else None
                self.append_activity(
                    "Remote",
                    payload_type,
                    "Received",
                    preview,
                    replay_text=replay_text,
                )
                if acknowledged_protocol or self.clipboard_manager.has_clipboard_changed(payload):
                    options = {}
                    if PLATFORM == WINDOWS:
                        options['access_options'] = {'cancelled': lambda: (
                            not self._pending_clipboard.is_current(generation)
                            or not self.is_connected or self.client is not client
                            or win32clipboard.GetClipboardSequenceNumber() != sequence
                        )}
                    try:
                        applied = self.clipboard_manager.base64_to_clipboard(
                            base64_string=payload, type_=payload_type, **options
                        )
                    except Exception as error:
                        if PLATFORM == WINDOWS and isinstance(error, ClipboardApplyCancelled):
                            self.append_activity('Remote', payload_type, 'Superseded', '',
                                                 'Newer clipboard or connection state')
                            return
                        if PLATFORM != WINDOWS or not isinstance(error, ClipboardBusyError):
                            raise
                        self._defer_received(client, generation, pending_key, sequence, payload,
                                             payload_type, metadata, acknowledged_protocol)
                        return
                    if applied and acknowledged_protocol:
                        self._ack_current_apply(client, generation, delivery_key, fingerprint, metadata)
                else:
                    self.append_activity(
                        "Remote",
                        payload_type,
                        "Ignored",
                        preview,
                        "Duplicate payload",
                        replay_text=replay_text,
                    )
        except json.decoder.JSONDecodeError:
            logging.error(
                "If cipher is enabled, please make sure it is enabled on all devices"
            )
            self.append_activity(
                "Remote",
                "Text",
                "Error",
                "",
                "Unable to decode JSON; check encryption settings",
            )
        except Exception as e:
            logging.error(f"Failed to receive data: {e}")
            self.append_activity("Remote", "Unknown", "Error", "", str(e))

    def append_activity(
        self,
        direction: str,
        payload_type: str,
        status: str,
        preview: str = "",
        detail: str = "",
        replay_text: str = None,
        delivery_id: str = None,
    ):
        if self.activity_log is not None:
            self.activity_log.append(
                direction=direction,
                payload_type=(payload_type or "text").title(),
                status=status,
                preview=preview,
                transport="P2S",
                detail=detail,
                replay_text=replay_text,
                delivery_id=delivery_id,
            )

    def manual_reconnect(self):
        self.disconnected = False
        self._reconnect_stop.clear()
        with self._connect_lock:
            if self.disconnected:
                return
            with self._state_lock:
                self.is_connected = False
                self._pending_clipboard.cancel()
            self.connect()

    def disconnect(self):
        self._pending_clipboard.cancel()
        self.disconnected = True
        self.connection_notifications.reset()
        self._reconnect_stop.set()
        self._reconnect_needed.set()
        self.is_auto_reconnecting = False
        self.is_connected = False
        with self._connect_lock:
            if self.client is not None:
                self.client.disconnect()
                logging.info("Websocket disconnected")
            self.clipboard_manager.stop()
            self.clipboard_manager.reset_duplicate_detector()
        if self._reconnect_thread and self._reconnect_thread is not current_thread():
            self._reconnect_thread.join()
