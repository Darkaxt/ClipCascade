import json
import logging
import time
import websocket
import asyncio
import uuid

from threading import Event, Lock, RLock, Thread
from typing import Dict, List, Optional
from core.config import Config
from interfaces.ws_interface import WSInterface
from utils.cipher_manager import CipherManager
from clipboard.clipboard_manager import ClipboardManager
from utils.notification_manager import NotificationManager
from utils.connection_notifications import ConnectionNotifications
from utils.request_manager import RequestManager
from utils.ssl_helper import websocket_sslopt_for_config
from utils.activity_log import ActivityLog
from core.constants import *
from aiortc import (
    RTCPeerConnection,
    RTCIceServer,
    RTCIceCandidate,
    RTCSessionDescription,
    RTCConfiguration,
    RTCDataChannel,
)

if PLATFORM.startswith(LINUX) and LINUX_USE_CLI_UI:
    from cli.tray import TaskbarPanel
else:
    from gui.tray import TaskbarPanel

# Inbound fragment budget: derived from the clipboard size limit as on Android
# (wire text is larger than the raw clipboard: base64, encryption), never above
# this ceiling.
P2P_RECEIVE_HARD_CAP_BYTES = 256 * 1024 * 1024
MAX_FRAGMENT_COUNT = (P2P_RECEIVE_HARD_CAP_BYTES + FRAGMENT_SIZE - 4) // (FRAGMENT_SIZE - 3)
FRAGMENT_EXPIRY_SECONDS = 60


class P2PManager(WSInterface):
    def __init__(self, config: Config, is_login_phase=True, activity_log: ActivityLog = None):
        self.config = config
        self.activity_log = activity_log
        self.clipboard_manager = ClipboardManager(
            self.config,
            activity_log=self.activity_log,
            transport="P2P",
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
        self.ws_client = None
        self.is_connected = False
        self.disconnected = False
        self.is_auto_reconnecting = False
        self._signaling_lock = RLock()
        self._signaling_stop = Event()
        self._mesh_cleanup_lock = asyncio.Lock()
        self.is_clipboard_monitoring_on = False

        # Fragment variables
        self.sending_fragment_id = ""  # The id of the fragment currently being sent
        self.receiving_fragments = {}
        self._fragment_transfer = None
        self._fragment_bytes = 0
        self._fragment_expiry = None
        self._refused_transfer = None
        self._dropped_transfer_id = None
        self.sending_fragment_stats: str = None
        self.receiving_fragment_stats: str = None

        # p2p variables
        self.my_peer_id: str = None  # Own peer id assigned by the server
        self.peers: set[str] = set()  # All peers in this 'room'
        self.peer_connections: dict[str, RTCPeerConnection] = (
            {}
        )  # Mapping: peer_id -> RTCPeerConnection
        self.data_channels: dict[str, RTCDataChannel] = {}  # Mapping: peer_id -> DataChannel
        self.live_connections: int = 0  # Number of open data channels (derived; see _sync)
        self._live_connections_lock = Lock()
        # If PEER_LIST arrives before ASSIGNED_ID (e.g. right after signaling reconnect), mesh setup waits.
        self._pending_peer_list: Optional[List[str]] = None

        # True during full P2P teardown (logout / signaling reconnect prep); suppresses ICE recovery.
        self._p2p_shutting_down: bool = False
        # Serialize recover + offer handling per peer (same asyncio loop as signaling handlers).
        self._peer_recovery_locks: Dict[str, asyncio.Lock] = {}
        self._dc_heartbeat_handle: Optional[asyncio.TimerHandle] = None

        # Event loop for asyncio
        self.loop = asyncio.new_event_loop()
        self.loop_thread = Thread(
            target=self.loop.run_forever, name="P2PManagerEventLoopThread", daemon=True
        )
        self.loop_thread.start()

    def schedule_task(self, coro):
        """Submit an async function to the manager's event loop thread."""
        return asyncio.run_coroutine_threadsafe(coro, self.loop)

    def _cancel_dc_heartbeat(self) -> None:
        if self._dc_heartbeat_handle is not None:
            self._dc_heartbeat_handle.cancel()
            self._dc_heartbeat_handle = None

    def _dc_heartbeat_tick(self) -> None:
        self._dc_heartbeat_handle = None
        if self.disconnected or self._p2p_shutting_down or not self.is_connected:
            return
        ping = json.dumps({"_cc_keepalive": True})
        for ch in list(self.data_channels.values()):
            try:
                if getattr(ch, "readyState", "") == "open":
                    ch.send(ping)
            except Exception:
                pass
        self._schedule_next_dc_heartbeat()

    def _schedule_next_dc_heartbeat(self) -> None:
        if self.disconnected or self._p2p_shutting_down or not self.is_connected:
            return
        self._cancel_dc_heartbeat()
        self._dc_heartbeat_handle = self.loop.call_later(
            P2P_DC_HEARTBEAT_INTERVAL_SEC, self._dc_heartbeat_tick
        )

    def _restart_dc_heartbeat(self) -> None:
        self._cancel_dc_heartbeat()
        if not self.disconnected and not self._p2p_shutting_down and self.is_connected:
            self._schedule_next_dc_heartbeat()

    def set_tray_ref(self, sys_tray: TaskbarPanel):
        """
        Sets the system tray reference.
        """
        self.sys_tray = sys_tray
        self.clipboard_manager.set_tray_ref(sys_tray)

    def _sync_live_connections_count(self):
        """Set live_connections from open data channels (avoids +/- drift and negatives)."""
        with self._live_connections_lock:
            self.live_connections = sum(
                1 for ch in self.data_channels.values() if getattr(ch, "readyState", "") == "open"
            )

    def get_stats(self) -> str:
        self._sync_live_connections_count()
        stats = "📊"
        with self._live_connections_lock:
            n = self.live_connections
        stats += f" Peers: {n}"
        if self.sending_fragment_stats is not None:
            stats += f" | Sending: {self.sending_fragment_stats}"
        if self.receiving_fragment_stats is not None:
            stats += f" | Receiving: {self.receiving_fragment_stats}"
        return stats

    def get_total_timeout(self):
        """
        Returns the total timeout value in milliseconds."""
        return (RECONNECT_WS_TIMER * 1000) + WEBSOCKET_TIMEOUT

    def _validate_saved_session_before_connect(self) -> tuple[bool, str]:
        session_result = self.request_manager.validate_session_result()
        if session_result.valid is False:
            msg = "Saved login no longer valid; please log in again"
            logging.error(
                "Saved login rejected before P2P signaling connect: %s",
                session_result.summary(),
            )
            self.disconnected = True
            self.is_auto_reconnecting = False
            self.is_connected = False
            self.config.data["cookie"] = None
            self.config.data["csrf_token"] = ""
            self.config.save()
            self.clipboard_manager.stop()
            self.is_clipboard_monitoring_on = False
            self.loop.call_soon_threadsafe(self._cancel_dc_heartbeat)
            if not self.is_login_phase:
                self.notification_manager.notify(
                    title=f"{APP_NAME}: Login Required",
                    message="Saved login no longer valid. Open ClipCascade and sign in again.",
                )
            return False, msg

        if session_result.valid is None:
            logging.warning(
                "Could not confirm saved login before P2P signaling connect; "
                "trying websocket anyway: %s",
                session_result.summary(),
            )

        return True, ""

    def connect(self) -> tuple[bool, str]:
        with self._signaling_lock:
            if self.is_login_phase and self.disconnected:
                self._signaling_stop = Event()
                self.disconnected = False
            run = self._signaling_stop
        return self._connect_signaling(run)

    def _open_signaling(self):
        self.ws_client = websocket.WebSocketApp(
            url=self.config.data["websocket_url"],
            header=self.request_manager.auth_headers(),
            on_open=self._on_ws_open,
            on_error=self._on_ws_error,
            on_message=self._on_ws_message,
            on_close=self._on_ws_close,
        )

        ws_run_kw = {
            "ping_interval": P2P_WS_PING_INTERVAL_SEC,
            "ping_timeout": P2P_WS_PING_TIMEOUT_SEC,
        }
        ws_sslopt = websocket_sslopt_for_config(self.config)
        if ws_sslopt:
            ws_run_kw["sslopt"] = ws_sslopt
        Thread(
            target=self.ws_client.run_forever,
            kwargs=ws_run_kw,
            daemon=True,
        ).start()

        if not self.is_clipboard_monitoring_on:
            # Start clipboard monitoring
            self.is_clipboard_monitoring_on = True
            self.clipboard_manager.on_copy(self.send)

    def _connect_signaling(self, run) -> tuple[bool, str]:
        ws = None
        try:
            with self._signaling_lock:
                if run is not self._signaling_stop or run.is_set() or self.disconnected:
                    return False, 'Websocket disconnected'
                if self.ws_client is not None and self.is_connected:
                    return True, ''
            session_ok, msg = self._validate_saved_session_before_connect()
            if not session_ok:
                return False, msg
            with self._signaling_lock:
                if run is not self._signaling_stop or run.is_set() or self.disconnected:
                    return False, 'Websocket disconnected'
                if self.ws_client is not None:
                    return True, ''
                self._open_signaling()
                ws = self.ws_client

            if not self.is_login_phase:
                return True, ""

            total_ms = 0
            while not self.is_connected:
                if run.wait(0.25) or self.ws_client is not ws:
                    return False, 'Websocket disconnected'
                total_ms += 250
                if 0 < WEBSOCKET_TIMEOUT < total_ms:
                    raise TimeoutError(
                        f"Connection to {self.config.data['websocket_url']} timed out"
                    )

            return True, "Websocket connected"
        except Exception as e:
            msg = f"Failed to connect websocket: {e}"
            logging.error(msg)
            try:
                if ws is not None:
                    self.ws_close(expected=ws)
            except Exception:
                pass
            return False, msg

    def _on_ws_close(self, ws, *args):
        with self._signaling_lock:
            if ws is not self.ws_client:
                return
            self.ws_client = None
            self.is_connected = False
            if self.is_login_phase or self.disconnected:
                return
            run = self._signaling_stop
            self.is_auto_reconnecting = True
            self.connection_notifications.lost()
        if not run.wait(RECONNECT_WS_TIMER):
            self._connect_signaling(run)

    def manual_reconnect(self):
        with self._signaling_lock:
            self._signaling_stop.set()
            run = self._signaling_stop = Event()
            self.disconnected = False
            ws = self._detach_signaling()
        if ws is not None:
            ws.close()
        self._connect_signaling(run)

    def _on_ws_message(self, ws, message):
        if ws is self.ws_client and not self.disconnected:
            self.schedule_task(self._on_ws_message_async(message, ws))

    async def _on_ws_message_async(self, message, ws=None):
        if ws is not None and (ws is not self.ws_client or self.disconnected):
            return
        try:
            data = json.loads(message)
            msg_type = data.get("type")
            # Signalling messages carry SDP and peer data: log the type only.
            logging.debug("<<< " + str(msg_type))

            if msg_type == "ASSIGNED_ID":
                if self.my_peer_id is not None and self.my_peer_id != data["peerId"]:
                    await self._cleanup_peer_connections()
                self.my_peer_id = data["peerId"]
                if self._pending_peer_list is not None:
                    pending = self._pending_peer_list
                    self._pending_peer_list = None
                    await self._handle_peer_list(pending)
            elif msg_type == "PEER_LIST":
                await self._handle_peer_list(data["peers"])
            elif msg_type == "OFFER":
                await self._handle_offer(data["fromPeerId"], data["offer"])

            elif msg_type == "ANSWER":
                await self._handle_answer(data["fromPeerId"], data["answer"])

            elif msg_type == "ICE_CANDIDATE":
                await self._handle_ice_candidate(data["fromPeerId"], data["candidate"])

        except Exception as e:
            logging.error(f"Failed to handle websocket message: {e}")

    async def _prepare_reconnect_bootstrap(self, ws):
        """
        Runs on the asyncio signaling loop thread.
        Resets bootstrap state and tears down old mesh without clobbering newer
        ASSIGNED_ID / PEER_LIST values that may arrive during cleanup.
        """
        async with self._mesh_cleanup_lock:
            if self.ws_client is not ws or self.disconnected:
                return
            self.my_peer_id = None
            self._pending_peer_list = None
            self.reset_receiving_fragments()
            await self._cleanup_peer_connections(clear_bootstrap_state=False)

    def _on_ws_open(self, ws, *args):
        try:
            if self.disconnected or ws is not self.ws_client:
                ws.close()
                return

            # Tear down WebRTC after any signaling reconnect so PEER_LIST recreates PCs.
            try:
                fut = asyncio.run_coroutine_threadsafe(
                    self._prepare_reconnect_bootstrap(ws), self.loop
                )
                # Upper bound: N peers * P2P_PC_CLOSE_TIMEOUT + margin;
                fut.result(timeout=90)
            except Exception as e:
                logging.warning(
                    "P2P peer cleanup on signaling open: %s",
                    e if str(e) else type(e).__name__,
                )

            with self._signaling_lock:
                if self.disconnected or ws is not self.ws_client:
                    return
                self.is_connected = True
                self.is_auto_reconnecting = False
                self.loop.call_soon_threadsafe(self._restart_dc_heartbeat)
                self.connection_notifications.connected()
        except Exception as e:
            logging.error(f"Failed to open P2P signaling session: {e}")

    def _on_ws_error(self, ws, error, *args):
        logging.debug(error)

    def ws_send(self, data: dict):
        try:
            if self.ws_client is None or not self.is_connected:
                return

            message = json.dumps(data)
            logging.debug(">>> " + str(data.get("type")))
            self.ws_client.send(message)
        except Exception as e:
            logging.error(f"Failed to send websocket message: {e}")

    def _detach_signaling(self):
        ws, self.ws_client = self.ws_client, None
        self.is_connected = False
        self.is_auto_reconnecting = False
        return ws

    def ws_close(self, expected=None):
        with self._signaling_lock:
            if expected is not None and self.ws_client is not expected:
                return
            ws = self._detach_signaling()
        if ws is not None:
            ws.close()

    def disconnect(self):
        with self._signaling_lock:
            self.disconnected = True
            self._signaling_stop.set()
            ws = self._detach_signaling()
            self.connection_notifications.reset()
            self.clipboard_manager.reset_duplicate_detector()
            self.clipboard_manager.stop()
            self.is_clipboard_monitoring_on = False
            self.schedule_task(self._disconnect(ws))

    async def _disconnect(self, ws):
        try:
            if ws is not None:
                ws.close()
            async with self._mesh_cleanup_lock:
                if self.disconnected:
                    await self._cleanup_peer_connections()
                    self.reset_receiving_fragments()
        except Exception as e:
            logging.error(f"Failed to disconnect websocket: {e}")

    async def _cleanup_peer_connections(self, clear_bootstrap_state: bool = True):
        self._p2p_shutting_down = True
        self._cancel_dc_heartbeat()
        try:
            try:
                for dc in list(self.data_channels.values()):
                    try:
                        dc.close()
                    except Exception:
                        pass

                for pc in list(self.peer_connections.values()):
                    try:
                        await asyncio.wait_for(pc.close(), timeout=P2P_PC_CLOSE_TIMEOUT_SEC)
                    except (asyncio.TimeoutError, asyncio.CancelledError, Exception):
                        pass
            finally:
                if clear_bootstrap_state:
                    self.my_peer_id = None
                self.peers.clear()
                self.peer_connections.clear()
                self.data_channels.clear()
                if clear_bootstrap_state:
                    self._pending_peer_list = None
                self._peer_recovery_locks.clear()
                with self._live_connections_lock:
                    self.live_connections = 0
        finally:
            self._p2p_shutting_down = False

    async def _handle_peer_list(self, peer_list):
        """
        The server has told us about the entire set of peer IDs in this 'room'.
        We create connections or data channels accordingly.
        """
        updated_peers = set(peer_list)
        # Keep room membership in sync before closing stale PCs so ICE recovery does not
        # treat removed peers as still present when data-channel close handlers run.
        self.peers = updated_peers
        await self._remove_stale_peers(updated_peers)

        if self.my_peer_id is None:
            self._pending_peer_list = list(peer_list)
            return

        # 3) For each peer, if we have no RTCPeerConnection, create one
        for pid in self.peers:
            if pid == self.my_peer_id:
                continue  # Ignore self

            if pid not in self.peer_connections:
                pc = self._create_peer_connection(pid)
                self.peer_connections[pid] = pc

                # TIE-BREAKER logic:
                # We only createOffer if we are the "lesser" peer ID (i.e. myPeerId < pid).
                # This helps avoid collisions where both sides create an offer simultaneously.
                if self.my_peer_id < pid:
                    # We are the "offerer"
                    channel = pc.createDataChannel("cliptext")
                    self.data_channels[pid] = channel
                    self._setup_data_channel(pid, channel)
                    await self._create_offer(pid)

    async def _remove_stale_peers(self, updated_peers):
        """
        Close connections and data channels for peers that no longer exist in updated_peers.
        """
        # Find which peers are no longer present
        stale_ids = set(self.peer_connections.keys()) - updated_peers
        for old_pid in stale_ids:
            logging.debug(f"Removing stale peer: {old_pid}")
            self._peer_recovery_locks.pop(old_pid, None)
            # Close data channel
            dc = self.data_channels.pop(old_pid, None)
            if dc is not None:
                try:
                    dc.close()
                except Exception:
                    pass

            # Close RTCPeerConnection
            pc = self.peer_connections.pop(old_pid, None)
            if pc is not None:
                try:
                    await asyncio.wait_for(pc.close(), timeout=P2P_PC_CLOSE_TIMEOUT_SEC)
                except (asyncio.TimeoutError, asyncio.CancelledError, Exception):
                    pass

        self._sync_live_connections_count()

    def _get_peer_lock(self, peer_id: str) -> asyncio.Lock:
        lock = self._peer_recovery_locks.get(peer_id)
        if lock is None:
            lock = asyncio.Lock()
            self._peer_recovery_locks[peer_id] = lock
        return lock

    async def _dispose_peer_connection(self, peer_id: str) -> None:
        """Close and drop one peer's DC/PC without changing self.peers (used by recovery and offer handling)."""
        dc = self.data_channels.pop(peer_id, None)
        if dc is not None:
            try:
                dc.close()
            except Exception:
                pass
        pc = self.peer_connections.pop(peer_id, None)
        if pc is not None:
            try:
                await asyncio.wait_for(pc.close(), timeout=P2P_PC_CLOSE_TIMEOUT_SEC)
            except (asyncio.TimeoutError, asyncio.CancelledError, Exception):
                pass
        self._sync_live_connections_count()

    async def _recover_peer_transport(
        self, remote_peer_id: str, dead_pc: Optional[RTCPeerConnection] = None
    ) -> None:
        """
        Re-establish WebRTC to a peer that is still in the room after ICE failure or data-channel loss.
        Signaling WebSocket stays up; no server change required.
        """
        if self._p2p_shutting_down or self.disconnected or self.is_login_phase:
            return
        if self.my_peer_id is None or remote_peer_id not in self.peers:
            return
        if dead_pc is not None and self.peer_connections.get(remote_peer_id) is not dead_pc:
            return

        lock = self._get_peer_lock(remote_peer_id)
        async with lock:
            if self._p2p_shutting_down or self.disconnected or self.my_peer_id is None:
                return
            if remote_peer_id not in self.peers:
                return
            if dead_pc is not None and self.peer_connections.get(remote_peer_id) is not dead_pc:
                return
            if dead_pc is None:
                ch = self.data_channels.get(remote_peer_id)
                if ch is not None and getattr(ch, "readyState", "") == "open":
                    return

            logging.info("P2P: recovering WebRTC transport to peer %s", remote_peer_id)

            await self._dispose_peer_connection(remote_peer_id)

            if (
                self._p2p_shutting_down
                or self.my_peer_id is None
                or remote_peer_id not in self.peers
            ):
                return

            pc = self._create_peer_connection(remote_peer_id)
            self.peer_connections[remote_peer_id] = pc

            if self.my_peer_id < remote_peer_id:
                channel = pc.createDataChannel("cliptext")
                self.data_channels[remote_peer_id] = channel
                self._setup_data_channel(remote_peer_id, channel)
                await self._create_offer(remote_peer_id)

    def _create_peer_connection(self, remote_peer_id: str) -> RTCPeerConnection:
        """
        Create and return a new RTCPeerConnection, wired up with ICE-candidate and data-channel handling.
        """
        pc = RTCPeerConnection(
            configuration=RTCConfiguration(
                iceServers=[RTCIceServer(urls=[self.config.data["stun_url"]])]
            )
        )

        @pc.on("icecandidate")
        def on_icecandidate(candidate: RTCIceCandidate):
            # This fires when the local side gathers an ICE candidate
            if candidate is not None:
                candidate_line = P2PManager.dict_to_ice_candidate_line(
                    {
                        "component": candidate.component,
                        "foundation": candidate.foundation,
                        "ip": candidate.ip,
                        "port": candidate.port,
                        "priority": candidate.priority,
                        "protocol": candidate.protocol,
                        "type": candidate.type,
                        "raddr": candidate.relatedAddress,
                        "rport": candidate.relatedPort,
                        "tcptype": candidate.tcpType,
                    }
                )
                self.ws_send(
                    {
                        "type": "ICE_CANDIDATE",
                        "fromPeerId": self.my_peer_id,
                        "toPeerId": remote_peer_id,
                        "candidate": {
                            "candidate": candidate_line,
                            "sdpMid": candidate.sdpMid,
                            "sdpMLineIndex": candidate.sdpMLineIndex,
                        },
                    }
                )

        @pc.on("connectionstatechange")
        def on_connectionstatechange():
            try:
                state = pc.connectionState
            except Exception:
                return
            if state in ("failed", "closed"):
                self.schedule_task(self._recover_peer_transport(remote_peer_id, pc))

        @pc.on("datachannel")
        def on_datachannel(channel):
            # This fires when the remote side creates a datachannel
            self.data_channels[remote_peer_id] = channel
            self._setup_data_channel(remote_peer_id, channel)

        return pc

    async def _create_offer(self, remote_peer_id: str):
        """
        Create an SDP offer for the specified remote peer and send it out via signaling.
        """
        pc = self.peer_connections[remote_peer_id]
        offer = await pc.createOffer()
        await pc.setLocalDescription(offer)

        self.ws_send(
            {
                "type": "OFFER",
                "fromPeerId": self.my_peer_id,
                "toPeerId": remote_peer_id,
                "offer": {
                    "type": pc.localDescription.type,
                    "sdp": pc.localDescription.sdp,
                },
            }
        )

    async def _handle_offer(self, from_peer_id: str, offer: dict):
        """
        Respond to an incoming OFFER from a remote peer.
        Always replaces any existing RTCPeerConnection for this peer before applying
        the SDP: recovery sends a full new offer; applying it on an already-connected
        PC leaves ICE/datachannel mismatched (remote shows Peers: 1, local 0).
        """
        if self._p2p_shutting_down:
            return
        # Ignore delayed/stale OFFERs for peers no longer present in the latest PEER_LIST.
        # Startup guard: allow early signaling before ASSIGNED_ID/PEER_LIST is established.
        if self.my_peer_id is not None and self.peers and from_peer_id not in self.peers:
            logging.debug("Ignoring stale OFFER for removed peer: %s", from_peer_id)
            return
        lock = self._get_peer_lock(from_peer_id)
        async with lock:
            # TOCTOU guard: PEER_LIST can change after the outer fast-path check.
            if self.my_peer_id is not None and self.peers and from_peer_id not in self.peers:
                logging.debug("Ignoring stale OFFER for removed peer (in-lock): %s", from_peer_id)
                return
            if from_peer_id in self.peer_connections:
                await self._dispose_peer_connection(from_peer_id)
            pc = self._create_peer_connection(from_peer_id)
            self.peer_connections[from_peer_id] = pc

            desc = RTCSessionDescription(sdp=offer["sdp"], type=offer["type"])
            await pc.setRemoteDescription(desc)

            answer = await pc.createAnswer()
            await pc.setLocalDescription(answer)

            self.ws_send(
                {
                    "type": "ANSWER",
                    "fromPeerId": self.my_peer_id,
                    "toPeerId": from_peer_id,
                    "answer": {
                        "type": pc.localDescription.type,
                        "sdp": pc.localDescription.sdp,
                    },
                }
            )

    async def _handle_answer(self, from_peer_id: str, answer: dict):
        """
        Handle an incoming ANSWER to our previously sent OFFER.
        """
        pc = self.peer_connections.get(from_peer_id)
        if not pc:
            logging.warning(f"No peer connection exists for id={from_peer_id}, ignoring ANSWER.")
            return
        if getattr(pc, "connectionState", "") in ("failed", "closed"):
            logging.debug("Ignoring ANSWER for dead peer connection: %s", from_peer_id)
            return
        desc = RTCSessionDescription(sdp=answer["sdp"], type=answer["type"])
        await pc.setRemoteDescription(desc)

    async def _handle_ice_candidate(self, from_peer_id: str, candidate_data: dict):
        """
        Handle an incoming ICE candidate from the remote peer.
        """
        pc = self.peer_connections.get(from_peer_id)
        if not pc:
            logging.warning(
                f"No peer connection exists for id={from_peer_id}, ignoring ICE_CANDIDATE."
            )
            return
        if getattr(pc, "connectionState", "") in ("failed", "closed"):
            logging.debug("Ignoring ICE candidate for dead peer connection: %s", from_peer_id)
            return

        parsed_candidate = P2PManager.parse_ice_candidate_line(candidate_data.get("candidate"))
        ice_candidate = RTCIceCandidate(
            component=parsed_candidate.get("component"),
            foundation=parsed_candidate.get("foundation"),
            ip=parsed_candidate.get("ip"),
            port=parsed_candidate.get("port"),
            priority=parsed_candidate.get("priority"),
            protocol=parsed_candidate.get("protocol"),
            type=parsed_candidate.get("type"),
            relatedAddress=parsed_candidate.get("raddr"),
            relatedPort=parsed_candidate.get("rport"),
            sdpMid=candidate_data.get("sdpMid"),
            sdpMLineIndex=candidate_data.get("sdpMLineIndex"),
            tcpType=parsed_candidate.get("tcptype"),
        )
        await pc.addIceCandidate(ice_candidate)

    def _setup_data_channel(self, remote_peer_id: str, channel: RTCDataChannel):
        """
        Set up handlers for an RTCDataChannel (open, message, close, error).
        """

        @channel.on("open")
        def on_open():
            self._sync_live_connections_count()

        if channel.readyState == "open":
            self._sync_live_connections_count()

        @channel.on("message")
        def on_message(message):
            self._receive(message, channel)

        @channel.on("close")
        def on_close():
            self._sync_live_connections_count()
            self.schedule_task(self._recover_peer_transport(remote_peer_id, None))

        @channel.on("error")
        def on_error(e):
            logging.error(f"[data] Data channel error with {remote_peer_id}: {e}")
            self._sync_live_connections_count()

    def is_resend_available(self) -> bool:
        return self.is_connected and any(c.readyState == "open" for c in self.data_channels.values())

    def resend_text(self, content: str) -> bool:
        if not self.is_resend_available():
            return False
        if not self.clipboard_manager.is_clipboard_size_within_limit(content, "text"):
            return False
        self.schedule_task(self._send(content, "text", force=True))
        return True

    def send(self, payload: str, payload_type: str = "text"):
        self.schedule_task(self._send(payload, payload_type))

    def reset_sending_fragment_id(self):
        self.sending_fragment_id = ""
        self.sending_fragment_stats = None

    async def _send(self, payload: str, payload_type: str = "text", force=False):
        try:
            replay_text = payload if payload_type.lower() == "text" else None
            # Without application ACK support, a fresh P2P copy is unconfirmed.
            if not self.clipboard_manager.is_remote_clipboard_echo(payload) or force:
                preview = ActivityLog.preview_payload(payload, payload_type)
                self.reset_sending_fragment_id()
                self.reset_receiving_fragments()

                raw_payload_size_in_bytes = len(payload.encode("utf-8"))

                if self.config.data["cipher_enabled"]:
                    payload = CipherManager.encode_to_json_string(
                        **self.cipher_manager.encrypt(payload)
                    )

                fragments = P2PManager.fragment_string(payload)
                metadata = {
                    "id": str(uuid.uuid4()),
                    "isFragmented": len(fragments) > 1,
                    "index": 0,
                    "totalFragments": len(fragments),
                    "combinedRawPayloadSizeInBytes": raw_payload_size_in_bytes,
                }

                self.sending_fragment_id = metadata["id"]
                recipients = [ch for ch in self.data_channels.values() if ch.readyState == 'open']
                for fragment in fragments:
                    if self.sending_fragment_id != metadata["id"]:
                        break

                    body = json.dumps(
                        {
                            "payload": fragment,
                            "type": payload_type,
                            "metadata": metadata,
                        }
                    )
                    metadata["index"] += 1

                    accepted = []
                    for channel in recipients:
                        if channel.readyState == 'open':
                            try:
                                channel.send(body)
                            except Exception:
                                logging.debug('Data channel did not accept clipboard fragment', exc_info=True)
                            else:
                                accepted.append(channel)
                    recipients = accepted
                    if not recipients:
                        self.reset_sending_fragment_id()
                        self.append_activity('Local', payload_type, 'Error', preview,
                                             'No recipient available', replay_text=replay_text)
                        return

                    if metadata["isFragmented"]:
                        self.sending_fragment_stats = (
                            f"{metadata['index']}/{metadata['totalFragments']}"
                        )
                else:
                    self.reset_sending_fragment_id()
                    self.append_activity(
                        "Local",
                        payload_type,
                        "Sent",
                        preview,
                        replay_text=replay_text,
                    )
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

    def reset_receiving_fragments(self):
        self.receiving_fragments.clear()
        self._fragment_transfer = None
        self._fragment_bytes = 0
        if self._fragment_expiry is not None:
            self._fragment_expiry.cancel()
            self._fragment_expiry = None
        self.receiving_fragment_stats = None

    def _fragment_budget_bytes(self) -> int:
        limit = self.config.data.get('max_clipboard_size_local_limit_bytes')
        if type(limit) is int and limit >= 0:
            return min(P2P_RECEIVE_HARD_CAP_BYTES, limit * 2 + 65536)
        return P2P_RECEIVE_HARD_CAP_BYTES

    def _refuse_transfer(self, transfer_id, payload_type, detail):
        # One log line and one Activity row per refused transfer and reason.
        if (transfer_id, detail) == self._refused_transfer:
            return
        self._refused_transfer = (transfer_id, detail)
        logging.warning(f'P2P transfer refused: {detail}')
        self.append_activity('Remote', payload_type or 'text', 'Error', '', detail)

    def _expire_fragments(self):
        transfer = self._fragment_transfer
        self.reset_receiving_fragments()
        if transfer is not None:
            self._refuse_transfer(transfer[1], transfer[3], 'Incomplete clipboard transfer expired')

    def _accept_fragment(self, source, metadata, payload_type, payload):
        transfer_id = metadata.get('id')
        count, index = metadata.get('totalFragments'), metadata.get('index')
        # No per-fragment upper bound: 3.2.0.42 Android senders can exceed
        # FRAGMENT_SIZE when a character is cut at the boundary. The total
        # budget below bounds what is buffered.
        size = len(payload.encode('utf-8'))
        if (not isinstance(transfer_id, str) or not 1 <= len(transfer_id) <= 128
                or type(count) is not int or not 2 <= count <= MAX_FRAGMENT_COUNT
                or type(index) is not int or not 0 <= index < count
                or size <= 0):
            self._refuse_transfer(transfer_id if isinstance(transfer_id, str) else None,
                                  payload_type, 'Invalid clipboard fragment refused')
            return None
        if transfer_id == self._dropped_transfer_id and index != 0:
            return None  # the rest of a transfer dropped for its size
        transfer = (source, transfer_id, count, payload_type, metadata['combinedRawPayloadSizeInBytes'])
        if self._fragment_transfer != transfer:
            if self._fragment_transfer is not None and index != 0:
                return None
            self.reset_receiving_fragments()
            self._fragment_transfer = transfer
        if index in self.receiving_fragments:
            return None
        if self._fragment_bytes + size > self._fragment_budget_bytes():
            self.reset_receiving_fragments()
            self._dropped_transfer_id = transfer_id
            self._refuse_transfer(transfer_id, payload_type,
                                  'Clipboard transfer exceeds the size limit')
            return None
        self.receiving_fragments[index] = payload
        self._fragment_bytes += size
        # The deadline runs from the last fragment, so a slow but live transfer completes.
        if self._fragment_expiry is not None:
            self._fragment_expiry.cancel()
        self._fragment_expiry = self.loop.call_later(FRAGMENT_EXPIRY_SECONDS, self._expire_fragments)
        self.receiving_fragment_stats = f'{len(self.receiving_fragments)}/{count}'
        if len(self.receiving_fragments) == count:
            assembled = ''.join(self.receiving_fragments[i] for i in range(count))
            self.reset_receiving_fragments()
            return assembled
        return None

    def _receive(self, frame: any, source=None) -> str:
        try:
            body = json.loads(frame)
            if isinstance(body, dict) and body.get("_cc_keepalive") is True:
                return
            self.reset_sending_fragment_id()
            payload = body["payload"]
            payload_type = body.get("type", "text")
            metadata = body.get("metadata")

            # Check if the payload exceeds the maximum size: first layer protection
            if (
                metadata is not None
                and self.config.data["max_clipboard_size_local_limit_bytes"] is not None
                and metadata["combinedRawPayloadSizeInBytes"]
                > self.config.data["max_clipboard_size_local_limit_bytes"]
            ):
                self.reset_receiving_fragments()
                logging.debug(
                    f"Payload size limit exceeded: {metadata['combinedRawPayloadSizeInBytes']} bytes exceeds {self.config.data['max_clipboard_size_local_limit_bytes']} bytes"
                )
                return

            if metadata is not None and metadata.get('isFragmented') is True:
                payload = self._accept_fragment(source, metadata, payload_type, payload)
                if payload is None:
                    return

            if self.config.data["cipher_enabled"]:
                payload = self.cipher_manager.decrypt(
                    **CipherManager.decode_from_json_string(payload)
                )

            preview = ActivityLog.preview_payload(payload, payload_type)
            replay_text = payload if payload_type.lower() == "text" else None
            self.append_activity(
                "Remote",
                payload_type,
                "Received",
                preview,
                replay_text=replay_text,
            )
            if self.clipboard_manager.has_clipboard_changed(payload):
                self.reset_receiving_fragments()
                self.clipboard_manager.base64_to_clipboard(
                    base64_string=payload, type_=payload_type
                )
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
            logging.error("If cipher is enabled, please make sure it is enabled on all devices")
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
    ):
        if self.activity_log is not None:
            self.activity_log.append(
                direction=direction,
                payload_type=(payload_type or "text").title(),
                status=status,
                preview=preview,
                transport="P2P",
                detail=detail,
                replay_text=replay_text,
            )

    @staticmethod
    def fragment_string(s: str, fragment_size: int = FRAGMENT_SIZE) -> list[str]:
        """
        Splits a string into a list of fragments, each with a maximum size of `fragment_size` bytes.

        Args:
            s (str): The string to fragment.
            fragment_size (int): The maximum size of each fragment in bytes.

        Returns:
            list[str]: A list of string fragments.
        """
        if fragment_size <= 0:
            raise ValueError('Fragment size must be positive')
        data = s.encode('utf-8')
        if not data:
            return ['']
        fragments = []
        start = 0
        while start < len(data):
            end = min(start + fragment_size, len(data))
            while end < len(data) and data[end] & 0xC0 == 0x80:
                end -= 1
            if end == start:
                raise ValueError('Fragment cannot fit a complete UTF-8 code point')
            fragments.append(data[start:end].decode('utf-8'))
            start = end
        return fragments

    @staticmethod
    def parse_ice_candidate_line(candidate_line: str) -> dict:
        """
        Parse a full ICE candidate line into its constituent fields.

        Returns a dict with keys:
            foundation, component, protocol, priority,
            ip, port, type,
            raddr, rport, tcptype, generation, ufrag, network-id, network-cost,
            plus any other unrecognized "key value" pairs.

        Example ICE candidate line:
            "candidate:3365442476 1 udp 2113939711 4c76248e-9690-49db-9043-6cd01cc3a9b4.local 59478 typ host generation 0 ufrag HoZP network-cost 999"
        """
        candidate_line = candidate_line.strip()
        tokens = candidate_line.split()

        # 1) Must start with something like "candidate:..."
        if not tokens or not tokens[0].startswith("candidate:"):
            raise ValueError("Not a valid ICE candidate line (must start with 'candidate:').")

        # 2) Basic mandatory fields (RFC 5245)
        #
        #    candidate:<foundation> <component> <protocol> <priority> <ip> <port> typ <candType>
        #    e.g.:
        #    "candidate:3365442476 1 udp 2113939711 192.168.1.10 5000 typ host ..."
        foundation = tokens[0].split(":", 1)[1]
        component = int(tokens[1])
        protocol = tokens[2].lower()
        priority = int(tokens[3])
        ip = tokens[4]
        port = int(tokens[5])

        # Next token should be "typ"
        if tokens[6] != "typ":
            raise ValueError(
                f"Expected 'typ' after port but found '{tokens[6]}' in ICE candidate line."
            )

        candidate_type = tokens[7]

        # 3) Optional fields come after index 8, usually as "key value" pairs
        #    e.g. "raddr 1.2.3.4 rport 1234 tcptype active generation 0 ufrag ABCD network-cost 999"
        extras = {}
        idx = 8
        while idx < len(tokens):
            key = tokens[idx]
            # If there's no "value" after this key, store None and break.
            if idx + 1 >= len(tokens):
                extras[key] = None
                break
            value = tokens[idx + 1]

            # Store it
            extras[key] = value
            idx += 2

        # 4) Pull out commonly known keys if they exist in extras
        raddr = extras.pop("raddr", None)
        rport = extras.pop("rport", None)
        tcptype = extras.pop("tcptype", None)
        generation = extras.pop("generation", None)
        ufrag = extras.pop("ufrag", None)
        network_id = extras.pop("network-id", None)
        network_cost = extras.pop("network-cost", None)

        # 5) Build final dictionary
        candidate_dict = {
            "foundation": foundation,
            "component": component,
            "protocol": protocol,
            "priority": priority,
            "ip": ip,
            "port": port,
            "type": candidate_type,
            "raddr": raddr,
            "rport": rport,
            "tcptype": tcptype,
            "generation": generation,
            "ufrag": ufrag,
            "network-id": network_id,
            "network-cost": network_cost,
            # Put anything else we didn't explicitly handle into 'extras'
            "extras": extras,
        }

        return candidate_dict

    @staticmethod
    def dict_to_ice_candidate_line(candidate_dict: dict) -> str:
        """
        Convert a dictionary of ICE candidate fields back into the ICE candidate line string.

        Expects a dict with at least the following keys:
            - foundation (str)
            - component (int)
            - protocol (str)
            - priority (int)
            - ip (str)
            - port (int)
            - type (str)

        The known optional keys are:
            - raddr, rport, tcptype, generation, ufrag
            - network-id, network-cost
        These will be appended as "key value" pairs if they exist (and are not None).

        Additionally, any leftover entries in candidate_dict["extras"] are appended at the end.

        Returns a line starting with "candidate:..."
        """
        foundation = candidate_dict["foundation"]
        component = candidate_dict["component"]
        protocol = candidate_dict["protocol"]
        priority = candidate_dict["priority"]
        ip = candidate_dict["ip"]
        port = candidate_dict["port"]
        candidate_type = candidate_dict["type"]

        line_parts = [
            f"candidate:{foundation}",
            str(component),
            protocol.lower(),
            str(priority),
            ip,
            str(port),
            "typ",
            candidate_type,
        ]

        # Append known optional fields if present.
        # (Only add if the value is not None)
        if candidate_dict.get("raddr") is not None:
            line_parts += ["raddr", str(candidate_dict["raddr"])]

        if candidate_dict.get("rport") is not None:
            line_parts += ["rport", str(candidate_dict["rport"])]

        if candidate_dict.get("tcptype") is not None:
            line_parts += ["tcptype", str(candidate_dict["tcptype"])]

        if candidate_dict.get("generation") is not None:
            line_parts += ["generation", str(candidate_dict["generation"])]

        if candidate_dict.get("ufrag") is not None:
            line_parts += ["ufrag", str(candidate_dict["ufrag"])]

        if candidate_dict.get("network-id") is not None:
            line_parts += ["network-id", str(candidate_dict["network-id"])]

        if candidate_dict.get("network-cost") is not None:
            line_parts += ["network-cost", str(candidate_dict["network-cost"])]

        # Finally, any 'extras' are appended at the end
        extras = candidate_dict.get("extras", {})
        for k, v in extras.items():
            line_parts.append(str(k))
            if v is not None:
                line_parts.append(str(v))

        return " ".join(line_parts)
