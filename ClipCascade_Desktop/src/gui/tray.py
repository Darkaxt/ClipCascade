import math
import os
import queue
import sys
import threading
import time
import tkinter as tk
from tkinter import filedialog
import webbrowser
from pystray import MenuItem as item, Menu

from core.config import Config
from gui.info import CustomDialog
from gui.activity import ActivityWindow
from utils.activity_log import ActivityLog
from utils.window_icon import (
    apply_clipboard_window_icon,
    create_clipboard_icon,
    create_clipboard_icon_with_dot,
    set_windows_app_user_model_id,
)
from utils.resilient_tray import ResilientIcon
from core.constants import *

if PLATFORM != WINDOWS:
    import subprocess


TRAY_REGISTRATION_HEARTBEAT_SECONDS = 30


def show_error_without_tk(message):
    """Report an error even when Tk itself cannot build windows."""
    if PLATFORM == WINDOWS:
        import ctypes

        # MB_OK | MB_ICONERROR | MB_SETFOREGROUND | MB_TOPMOST; own thread so Tk keeps running.
        threading.Thread(
            target=ctypes.windll.user32.MessageBoxW,
            args=(None, message, "ClipCascade", 0x0 | 0x10 | 0x10000 | 0x40000),
            daemon=True,
        ).start()
        return
    try:
        CustomDialog(message, msg_type="error").mainloop()
    except Exception as e:
        logging.error(f"Failed to show error dialog: {e}")


class TaskbarPanel:
    def __init__(
        self,
        on_connect_callback: callable = None,
        on_disconnect_callback: callable = None,
        on_logoff_callback: callable = None,
        new_version_available: list = None,
        github_url: str = GITHUB_URL,
        donation_url: str = None,
        ws_interface=None,  # type= interfaces.ws_interface.WSInterface
        config: Config = None,
        activity_log: ActivityLog = None,
    ):
        self.on_connect_callback = on_connect_callback
        self.on_disconnect_callback = on_disconnect_callback
        self.on_logoff_callback = on_logoff_callback
        self.new_version_available = new_version_available
        self.github_url = github_url
        self.donation_url = donation_url
        self.ws_interface = ws_interface
        clipboard_manager = getattr(ws_interface, "clipboard_manager", None)
        self.copy_text_locally = getattr(
            clipboard_manager,
            "copy_text_locally",
            None,
        )
        self.config = config
        self.activity_log = activity_log or ActivityLog()

        self.is_disconnecting = False
        self.disconnecting_items = None
        self.is_file_download_enabled = False
        self.file_download_items = None
        self.previous_stats: str = ""
        self.previous_stats_items = None
        self._activity_window_lock = threading.Lock()
        self._activity_window_active = False
        self._tk_tasks = queue.Queue()
        self._tk_ready = threading.Event()
        self.root = None

        self._start_tk_loop()

        # Initial state: Connected
        self.is_connected = True

        # Create the tray icon
        self.icon = ResilientIcon(
            "ClipCascade", create_clipboard_icon(), menu=self.create_menu()
        )

        self.icon.title = "ClipCascade"

        self.update_stats()  # Start the stats update thread

    def run(self):
        self.icon.run()

    def _start_tk_loop(self):
        threading.Thread(target=self._run_tk_loop, daemon=True).start()
        self._tk_ready.wait(timeout=5)

    def _run_tk_loop(self):
        try:
            set_windows_app_user_model_id()
            self.root = tk.Tk()
            try:
                apply_clipboard_window_icon(self.root)
            except Exception:
                pass
            self.root.withdraw()  # Hide the root window

            # Hide dock icon on macOS after creating tkinter window
            if PLATFORM == MACOS:
                try:
                    from AppKit import NSApplication, NSApplicationActivationPolicyAccessory
                    NSApplication.sharedApplication().setActivationPolicy_(NSApplicationActivationPolicyAccessory)
                except ImportError:
                    pass

            self._tk_ready.set()
            self._drain_tk_tasks()
            self.root.mainloop()
        except Exception as e:
            logging.error(f"Failed to start Tk UI loop: {e}")
            self._tk_ready.set()

    def _drain_tk_tasks(self):
        while True:
            try:
                task = self._tk_tasks.get_nowait()
            except queue.Empty:
                break
            try:
                task()
            except Exception as e:
                logging.error(f"Failed to run Tk UI task: {e}")
        if self.root is not None:
            self.root.after(50, self._drain_tk_tasks)

    def _schedule_tk_task(self, task):
        if self.root is None:
            return False
        self._tk_tasks.put(task)
        return True

    def _stop_tk_loop(self):
        def stop():
            if self.root is not None:
                self.root.quit()
                self.root.destroy()

        self._schedule_tk_task(stop)

    def create_menu(self, item_: tuple = None):
        """Create the menu for the tray icon.

        Args:
            item_ (tuple, optional): The item that triggered the menu. Defaults to None.
            item_ = (text, location, callback)
        Returns:
            Menu: The menu for the tray icon.
        """
        # Menu items
        menu_items = [
            item("📋 Open Activity", self._open_activity, default=True),
            Menu.SEPARATOR,
            item("🗒️ Open Logs", self._open_logs),
            item("📂 Program Files", self._open_program_location),
            Menu.SEPARATOR,
            item("🏠 Homepage", self._open_homepage),
            item("❓ Help", self._open_help),
            item("💟 Donate", self._open_donate),
            item("🌐 GitHub", self._open_github),
            Menu.SEPARATOR,
            item("🔒 Logoff and Quit", self._on_logoff),
            item("❌ Quit", self._on_quit),
        ]

        # Add connect/disconnect option (top of the menu - 0 index)
        if not self.is_connected:
            menu_items.insert(0, item("🔗 Connect", self._on_connect, default=True))
        else:
            if self.is_disconnecting and self.disconnecting_items is not None:
                menu_items.insert(
                    self.disconnecting_items[1],
                    item(self.disconnecting_items[0], self.disconnecting_items[2]),
                )
            else:
                menu_items.insert(0, item("⛓️‍💥 Disconnect", self._on_disconnect))

        # Add update option (before the last 3 items)
        if self.new_version_available is not None and self.new_version_available[0]:
            menu_items.insert(
                len(menu_items) - 3,
                item(
                    f"🔄 Update ({self.new_version_available[2]} ➞ {self.new_version_available[1]})",
                    self._on_update,
                ),
            )

        # Add files download option (top of the menu - 0 index)
        if self.is_file_download_enabled and self.file_download_items is not None:
            menu_items.insert(
                self.file_download_items[1],
                item(
                    self.file_download_items[0],
                    self.file_download_items[2],
                ),
            )

        # Add stats option (top of the menu - 0 index)
        if self.previous_stats_items is not None:
            menu_items.insert(
                self.previous_stats_items[1],
                item(
                    self.previous_stats_items[0],
                    self.previous_stats_items[2],
                    enabled=self.previous_stats_items[2] is not None,
                ),
            )

        return Menu(*menu_items)

    def update_menu(self, item_: tuple = None):
        self.icon.menu = self.create_menu(item_=item_)

    def update_stats(self):
        threading.Thread(target=self._update_stats_thread, daemon=True).start()

    def _update_stats_thread(self):
        next_tray_registration_heartbeat = (
            time.monotonic() + TRAY_REGISTRATION_HEARTBEAT_SECONDS
        )
        while True:
            current_stats = self.ws_interface.get_stats()
            if current_stats is not None and self.previous_stats != current_stats:
                self.previous_stats = current_stats
                self.previous_stats_items = (current_stats, 0, None)
                self.update_menu()
            if (
                PLATFORM == WINDOWS
                and time.monotonic() >= next_tray_registration_heartbeat
            ):
                try:
                    self.icon.ensure_registration()
                except Exception as e:
                    logging.warning(f"Windows tray registration heartbeat failed: {e}")
                next_tray_registration_heartbeat = (
                    time.monotonic() + TRAY_REGISTRATION_HEARTBEAT_SECONDS
                )
            time.sleep(1)  # Sleep for 1 second

    @staticmethod
    def open_webbrowser(url):
        try:
            webbrowser.open(url)
        except Exception as e:
            CustomDialog(
                f"Failed to open the browser. Here is the URL: {url}\nError: {e}",
                msg_type="error",
            ).mainloop()

    def _on_update(self, icon, item):
        TaskbarPanel.open_webbrowser(self.new_version_available[3])

    def _on_connect(self, icon, item):
        if self.on_connect_callback:
            try:
                self.on_connect_callback()
            except Exception as e:
                pass
            self.is_connected = True
            self.update_menu()

    def _on_disconnect(self, icon, item):
        if self.on_disconnect_callback:
            self.on_disconnect_callback()
            if self.ws_interface is not None and self.ws_interface.is_auto_reconnecting:
                threading.Thread(
                    target=self._wait_to_disconnect, args=(icon, item), daemon=True
                ).start()
            else:
                self.is_connected = False
                self.update_menu()

    def _wait_to_disconnect(self, icon, item):
        """
        Wait for the auto-reconnect timer to expire before disconnecting.
        """
        if self.ws_interface is None:
            return

        timeout = math.ceil(self.ws_interface.get_total_timeout() / 1000)
        while timeout > 0:
            self.is_disconnecting = True
            self.disconnecting_items = (
                f"⏳ Disconnecting... ({timeout} sec)",
                0,
                None,
            )  # text, location, callback
            self.update_menu()
            time.sleep(1)  # seconds
            timeout -= 1
        self.is_disconnecting = False
        self.disconnecting_items = None
        self.ws_interface.is_auto_reconnecting = False
        self.is_connected = False
        self.update_menu()

    def _open_homepage(self, icon, item):
        TaskbarPanel.open_webbrowser(self.config.data["server_url"])

    def _open_github(self, icon, item):
        TaskbarPanel.open_webbrowser(self.github_url)

    def _open_help(self, icon, item):
        TaskbarPanel.open_webbrowser(HELP_URL)

    def _open_donate(self, icon, item):
        if self.donation_url is not None:
            TaskbarPanel.open_webbrowser(self.donation_url)

    def open_location(self, path):
        if PLATFORM == WINDOWS:
            os.startfile(path)
        elif PLATFORM == MACOS:
            subprocess.run(["open", path])
        elif PLATFORM.startswith(LINUX):
            subprocess.run(["xdg-open", path])

    def _open_logs(self, icon, item):
        log_file_path = os.path.join(get_program_files_directory(), LOG_FILE_NAME)
        if os.path.exists(log_file_path):
            try:
                self.open_location(log_file_path)
            except Exception as e:
                CustomDialog(
                    f"Failed to open the log file '{log_file_path}'.\nError: {e}",
                    msg_type="error",
                ).mainloop()
        else:
            CustomDialog(
                f"Log file not found at '{log_file_path}'.", msg_type="error"
            ).mainloop()

    def _open_program_location(self, icon, item):
        try:
            program_location = get_program_files_directory()
            self.open_location(program_location)
        except Exception as e:
            CustomDialog(
                f"Failed to open the program location '{program_location}'.\nError: {e}",
                msg_type="error",
            ).mainloop()

    def _open_activity(self, icon=None, item=None):
        with self._activity_window_lock:
            if self._activity_window_active:
                return
            self._activity_window_active = True

        def mark_inactive():
            with self._activity_window_lock:
                self._activity_window_active = False

        def open_window():
            try:
                ActivityWindow(
                    self.activity_log,
                    master=self.root,
                    on_close=mark_inactive,
                    copy_text_locally=self.copy_text_locally,
                    resend_text=getattr(self.ws_interface, "resend_text", None),
                    is_connected=lambda: self.ws_interface.is_resend_available(),
                    health_snapshot=self._activity_health,
                    on_reconnect=lambda: threading.Thread(target=self.ws_interface.manual_reconnect, daemon=True).start(),
                    on_account=lambda: self._on_logoff(None, None),
                    on_logs=lambda: self._open_logs(None, None),
                )
            except Exception as e:
                mark_inactive()
                logging.error(f"Failed to open activity window: {e}")
                show_error_without_tk(
                    "ClipCascade could not open its window. Quit and restart "
                    "ClipCascade; if this keeps happening, check the log.\n\n"
                    f"Error: {e}"
                )

        if not self._schedule_tk_task(open_window):
            mark_inactive()

    def _activity_health(self):
        manager = getattr(self.ws_interface, 'clipboard_manager', None)
        module = sys.modules.get(type(manager).__module__) if manager else None
        monitor = getattr(module, 'clipboard_monitor', None)
        thread = getattr(monitor, '_clipboard_thread', None)
        capture = 'Not reported'
        if PLATFORM == WINDOWS:
            hwnd = getattr(monitor, '_hwnd', None)
            capture = 'Watcher running' if (thread and thread.is_alive() and hwnd
                      and monitor.win32gui.IsWindow(hwnd) and getattr(monitor, '_callback_update', None)) else 'Not active'
        data = self.config.data if self.config else {}
        return {key: data.get(key) for key in ('server_url', 'cipher_enabled', 'enable_image_sharing', 'enable_file_sharing', 'notification')} | {
            'connected': bool(self.ws_interface and self.ws_interface.is_resend_available()),
            'capture': capture,
            'authentication': 'API key configured' if data.get('api_key') else 'Account sign-in',
        }

    def enable_files_download(self, files):
        self.is_file_download_enabled = True
        self.icon.icon = create_clipboard_icon_with_dot()
        self.file_download_items = (
            "📥 Download File(s)",
            0,
            lambda icon, item: self._on_download(icon, item, files),
        )
        self.update_menu()

    def disable_files_download(self):
        self.is_file_download_enabled = False
        self.file_download_items = None
        self.icon.icon = create_clipboard_icon()
        self.update_menu()

    def _on_download(self, icon, item, files):
        """Download the files to the user's Downloads folder."""
        try:
            try:
                if self.config.data["default_file_download_location"] != "":
                    target_directory = self.config.data[
                        "default_file_download_location"
                    ]
                else:
                    target_directory = filedialog.askdirectory(
                        title="Select location to Save File(s)",
                        initialdir=get_downloads_folder(),
                    )
                if not target_directory:
                    logging.debug("No directory selected. Exiting.")
                    return
            except RuntimeError as re:
                target_directory = os.path.join(
                    get_program_files_directory(), "downloads"
                )
                if not os.path.exists(target_directory):
                    os.makedirs(target_directory)
                logging.error(
                    f"A runtime error occurred while starting filedialog to select a directory. Error: {re}.\n"
                    + f"Setting the default location to the program directory '{target_directory}'."
                )
                CustomDialog(
                    f"ClipCascade 📥: Saving files to the program directory '{target_directory}'.",
                    msg_type="info",
                    timeout=5000,
                ).mainloop()

            # Save each file to the chosen directory
            for filename, file_obj in files.items():
                file_path = self._save_download(target_directory, filename, file_obj)
                logging.debug(f"Saved: {file_path}")

        except Exception as e:
            msg = f"An error occurred while downloading files. Error: {e}"
            logging.error(msg)
            CustomDialog(
                msg,
                msg_type="error",
            ).mainloop()

    @staticmethod
    def _save_download(directory, name, file_obj):
        # Reject paths, Windows alternate streams and normalized aliases.
        if (not name or name in ('.', '..') or name.endswith(('.', ' '))
                or any(c in name for c in '/\\:')
                or name.split('.')[0].rstrip().upper() in {
                    'CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$',
                    *(f'{prefix}{digit}' for prefix in ('COM', 'LPT') for digit in '123456789¹²³'),
                }):
            raise ValueError('Invalid download filename')
        stem, suffix = os.path.splitext(name)
        index = 0
        while True:
            candidate = name if index == 0 else f'{stem} ({index}){suffix}'
            path = os.path.join(directory, candidate)
            try:
                output = open(path, 'xb')
            except FileExistsError:
                index += 1
                continue
            with output:
                output.write(file_obj.getbuffer())
            return path

    def _on_logoff(self, icon, item):
        try:
            if self.on_logoff_callback:
                self.on_logoff_callback()
            self.icon.stop()
            self._stop_tk_loop()
        except Exception as e:
            CustomDialog(
                f"An error occurred while logging off: {e}", msg_type="error"
            ).mainloop()

    def _on_quit(self, icon, item):
        self.icon.stop()
        self._stop_tk_loop()
