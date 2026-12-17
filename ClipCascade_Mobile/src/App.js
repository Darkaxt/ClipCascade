import {
  PermissionsAndroid,
  Image,
  StyleSheet,
  Text,
  View,
  Linking,
  TextInput,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  NativeModules,
  Alert,
  SafeAreaView,
  StatusBar,
} from 'react-native';

import { useEffect, useState, useRef } from 'react';

import CheckBox from '@react-native-community/checkbox';

import notifee from '@notifee/react-native';
import { pbkdf2 } from '@react-native-module/pbkdf2';
import { Buffer } from 'buffer';
import { pickDirectory, isCancel } from '@react-native-documents/picker';
import { sha3_512 } from 'js-sha3';
import { DOMParser } from 'react-native-html-parser';

import {
  setDataInAsyncStorage,
  getDataFromAsyncStorage,
  getMultipleDataFromAsyncStorage,
  clearAsyncStorage,
} from './AsyncStorageManagement';
import {
  buildAuthHeaders,
  clearRejectedApiAuth,
  hasApiKey,
  hasStoredSession,
} from './AuthConfig';
import ConnectedWorkspace from './ConnectedWorkspace';
import { UI_COLORS as C } from './UiPresentation';
import {
  appendClipboardEvent,
  clearClipboardEvents,
} from './ClipboardEventLog';
import { registerClipboardResender } from './ClipboardResend';
import StartForegroundService from './StartForegroundService';
import {
  getStartupServiceState,
  probeForegroundService,
  shouldAutoRecoverForegroundService,
  shouldPersistStoppedStateAfterSessionValidation,
  SESSION_STATE,
  classifySessionResponse,
  isLogoutSuccess,
} from './ServiceHealth';
import { LOGIN_EXTRA_CONFIG_KEYS } from './SettingsConfig';
import SettingsPage from './SettingsPage';
import { syncEncryptionKeyToBase64 } from './SyncEncryptionKey';
import { enrollClient } from './ClientEnrollment';
import { shouldShowNewVersion } from './VersionCheck';
import { getInstalledAppVersion } from './AppVersion';
import { shouldApplyPolledStatusMessage } from './UiStatusMessage';

/*
 * These files are part of the ClipCascade project.
 *
 * (file) android\app\src\main\java\com\clipcascade\AsyncStorageBridge.kt
 * (file) android\app\src\main\java\com\clipcascade\BootReceiver.kt
 * (file) android\app\src\main\java\com\clipcascade\ClipboardFloatingActivity.kt
 * (file) android\app\src\main\java\com\clipcascade\ClipboardListenerModule.kt
 * (file) android\app\src\main\java\com\clipcascade\ClipboardListenerPackage.kt
 * (file) android\app\src\main\java\com\clipcascade\MainActivity.kt
 * (file) android\app\src\main\java\com\clipcascade\MainApplication.kt
 * (file) android\app\src\main\java\com\clipcascade\NativeBridgeModule.kt
 * (file) android\app\src\main\java\com\clipcascade\NativeBridgePackage.kt
 * (file) android\app\src\main\java\com\clipcascade\ScheduleService.kt
 * (file) android\app\src\main\java\com\clipcascade\SyncForegroundService.kt
 * (file) android\app\src\main\AndroidManifest.xml
 * (folder) android\app\src\main\res\
 * (file) android\app\build.gradle
 * (file) android\app\my-upload-key.keystore
 * (file) android\gradle.properties
 * (file) AsyncStorageManagement.js
 * (file) index.js
 * (file) StartForegroundService.js
 */

// Longest wait for the sync runner to confirm Stop before the native service
// is stopped anyway.
const STOP_WAIT_MS = 5000;

// Main App
export default function App() {
  const { NativeBridgeModule, ShizukuClipboard } = NativeModules;
  const appVersion = getInstalledAppVersion();

  const isMountedRef = useRef(true);

  const [newVersionAvailable, setNewVersionAvailable] = useState([false, '']);
  const [donateUrl, setDonateUrl] = useState(null);

  // Constants
  const MAX_LOGIN_AUTO_RETRY = 3; // Retry login attempts
  const FETCH_TIMEOUT = 5000; // 5 seconds
  const LOGIN_URL = '/login';
  const LOGOUT_URL = '/logout';
  const MAXSIZE_URL = '/max-size';
  const CSRF_URL = '/csrf-token';
  const SERVER_MODE_URL = '/server-mode';
  const WEBSOCKET_ENDPOINT = '/clipsocket';
  const VALIDATE_URL = '/validate-session';
  const WEBSOCKET_ENDPOINT_P2P = '/p2psignaling';
  const STUN_URL = '/stun-url';
  const VERSION_URL =
    'https://raw.githubusercontent.com/Darkaxt/ClipCascade/main/version.json';
  const GITHUB_URL = 'https://github.com/Darkaxt/ClipCascade';
  const RELEASE_URL = 'https://github.com/Darkaxt/ClipCascade/releases/latest';
  const APP_NAME = 'ClipCascade';
  const HELP_URL = `${GITHUB_URL}/blob/main/README.md`;
  const METADATA_URL =
    'https://raw.githubusercontent.com/Darkaxt/ClipCascade/main/metadata.json';

  // Request permissions for notifications
  PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);

  const fetchTimeout = async (input, init, timeout_ms = FETCH_TIMEOUT) => {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeout_ms);
      return await fetch(input, { ...init, signal: controller.signal });
    } catch (e) {
      throw e;
    }
  };

  //data hook
  const [data, setData] = useState({
    cipher_enabled: 'true',
    server_url: 'http://localhost:8080',
    websocket_url: '',
    username: '',
    api_key: '',
    api_client_id: '',
    api_client_name: '',
    sync_encryption_key: '',
    hashed_password: '',
    csrf_token: '',
    maxsize: '',
    hash_rounds: '664937',
    salt: '',
    save_password: 'false',
    max_clipboard_size_local_limit_bytes: '',
    relaunch_on_boot: 'false',
    enable_shizuku_clipboard_backend: 'false',
    enable_websocket_status_notification: 'false',
    enable_periodic_checks: 'true',
    enable_image_sharing: 'true',
    enable_file_sharing: 'true',
    server_mode: 'P2S',
    stun_url: '',
  });

  /*
   * Virtual/Helper Async Storage Fields:
   *
   * downloadFiles, filesAvailableToDownload, dirPath, wsStatusMessage, p2pStatusMessage, echo, wsIsRunning,
   * enableWSButton, foreground_service_stopped_running, password, wsForegroundServiceTerminated
   */

  // get data from async storage
  const getAsyncStorage = async () => {
    try {
      let data_s = { ...data };
      for (const key in data_s) {
        const value = await getDataFromAsyncStorage(key);
        //value === null means there is no key/data in async storage
        if (value !== null) {
          data_s[key] = value;
        }
      }
      return data_s;
    } catch (e) {
      throw e;
    }
  };

  //set data in async storage
  const setAsyncStorage = async data_s => {
    try {
      for (const key in data_s) {
        if (data_s[key] === null) {
          data_s[key] = '';
        }
        await setDataInAsyncStorage(key, data_s[key]);
      }
    } catch (e) {
      throw e;
    }
  };

  const clearRejectedApiAuthFromStorage = async data_s => {
    const nextData = clearRejectedApiAuth(data_s);
    await setDataInAsyncStorage('api_key', '');
    await setDataInAsyncStorage('api_client_id', '');
    await setDataInAsyncStorage('api_client_name', '');
    await setDataInAsyncStorage('csrf_token', '');
    await setDataInAsyncStorage('hashed_password', '');
    setData(previous => ({
      ...previous,
      api_key: '',
      api_client_id: '',
      api_client_name: '',
      csrf_token: '',
      hashed_password: '',
    }));
    return nextData;
  };

  // notification
  const onDisplayNotification = async () => {
    try {
      // remove work manager notification if exists
      await notifee.cancelAllNotifications();

      // start (or restart) the native sync service; a running runner is
      // superseded by the new one
      const result = await StartForegroundService();
      if (result[0] === false) {
        throw result[1];
      }
      NativeBridgeModule.clearInactiveServiceNotification();
    } catch (e) {
      throw e;
    }
  };

  // Without the battery optimization exemption, Samsung Device Care force-
  // stops sync and it stays dead until the app is opened. Asked when the user
  // starts sync; Android shows nothing once it is granted.
  const requestBackgroundExemption = () => {
    NativeBridgeModule.requestBackgroundExemption?.().catch(() => {});
  };

  const clearFiles = async () => {
    try {
      await setDataInAsyncStorage('filesAvailableToDownload', 'false');
      await setDataInAsyncStorage('downloadFiles', 'false');
      await setDataInAsyncStorage('dirPath', '');
      await notifee.cancelNotification(
        'ClipCascade_Download_Files_Notification_Id',
      );
      setEnableFilesDownloadButton(false);
    } catch (e) {
      throw e;
    }
  };

  const [initError, setInItError] = useState([false, '']);
  useEffect(() => {
    clearClipboardEvents();
    let disposePreview;

    // initialize
    const init = async () => {
      try {
        // The native hook is disabled in Release. Preview does not persist data,
        // start a service, contact a server or change the device clipboard.
        const preview = NativeBridgeModule.getUiPreviewMode?.();
        if (['history', 'health', 'settings', 'login'].includes(preview)) {
          setUiPreviewMode(preview);
          setData(current => ({
            ...current,
            server_url: 'https://clipboard.example',
            username: 'sample-user',
            cipher_enabled: 'true',
          }));
          setWsIsRunning('true');
          setCaptureState({ backend: 'shizuku', shizukuStatus: 'connected' });
          appendClipboardEvent({
            direction: 'inbound',
            type: 'text',
            status: 'error',
            content: 'Remember to bring the USB cable.',
            metadata: { statusDetail: 'Clipboard busy. Item was not applied.' },
          });
          appendClipboardEvent({
            direction: 'outbound',
            type: 'text',
            status: 'sent',
            content: 'C:\\Projects\\ClipCascade\\notes',
            metadata: { statusDetail: 'Awaiting clipboard application ACKs' },
          });
          appendClipboardEvent({
            direction: 'outbound',
            type: 'text',
            status: 'delivered',
            content: 'Meeting moved to 15:30.\nRoom 4, second floor.',
            metadata: {
              statusDetail:
                'All targeted recipients acknowledged clipboard application',
            },
          });
          disposePreview = registerClipboardResender({
            isConnected: () => true,
            send: async () => false,
          });
          setShowSettingsPage(preview === 'settings');
          setEnableWSPage(preview !== 'login');
          setEnableLoginPage(preview === 'login');
          setEnableLoadingPage(false);
          return;
        }
        // enable websocket button
        await setDataInAsyncStorage('enableWSButton', 'true');

        // start polling UI flags
        isMountedRef.current = true;
        pollUIFlags();

        let startupServiceState = null;

        // get data from async storage and initialize data hook
        let data_s = await getAsyncStorage();
        setData(data_s);

        // The watchdog's "stopped running" flag is not acted on here: an
        // enabled service is probed and recovered below, and a disabled one
        // must stay stopped (the flag can be stale from around a Stop).

        // Check if websocket is running, if so directly navigate to next page
        let wsIsRunning_s = await getDataFromAsyncStorage('wsIsRunning');
        if (wsIsRunning_s === null) {
          wsIsRunning_s = 'false';
        }
        // check if foreground service is running
        if (wsIsRunning_s === 'true') {
          setLoadingPageMessage('Checking foreground service...');
          let foregroundServiceIsActive = await probeForegroundService({
            setData: setDataInAsyncStorage,
            getData: getDataFromAsyncStorage,
          });
          startupServiceState = getStartupServiceState(
            wsIsRunning_s,
            foregroundServiceIsActive,
          );
          if (shouldAutoRecoverForegroundService(startupServiceState)) {
            setLoadingPageMessage('Restarting foreground service...');
            await onDisplayNotification();
            foregroundServiceIsActive = await probeForegroundService({
              setData: setDataInAsyncStorage,
              getData: getDataFromAsyncStorage,
            });
            startupServiceState = getStartupServiceState(
              wsIsRunning_s,
              foregroundServiceIsActive,
            );
          }
          wsIsRunning_s = startupServiceState.wsIsRunningForUi;
          if (startupServiceState.statusMessage !== '') {
            await clearFiles();
            await setDataInAsyncStorage(
              'wsStatusMessage',
              startupServiceState.statusMessage,
            );
          }
          if (startupServiceState.shouldPersistWsIsRunning) {
            await setDataInAsyncStorage('wsIsRunning', wsIsRunning_s);
          }
        }
        setWsIsRunning(wsIsRunning_s);

        if (wsIsRunning_s === 'true') {
          //enable websocket page
          setEnableLoadingPage(false);
          setEnableWSPage(true);
        } else {
          await setDataInAsyncStorage('p2pStatusMessage', '');
          //validate session
          setLoadingPageMessage('Verifying Session...');
          const validResult = await validateSession(data_s);
          setEnableLoadingPage(false);
          // An unreachable server is not a rejected session: a signed-in
          // client keeps its credentials and carries on. A fresh install or a
          // signed-out client has nothing to keep and goes to login.
          const keepOfflineSession =
            validResult[2] === SESSION_STATE.UNKNOWN && hasStoredSession(data_s);
          if (validResult[0] || keepOfflineSession) {
            if (!validResult[0]) {
              await setDataInAsyncStorage(
                'wsStatusMessage',
                '⚠️ Server unreachable; session not verified: ' + validResult[1],
              );
            }
            //enable websocket page
            setEnableWSPage(true);
            if (
              shouldPersistStoppedStateAfterSessionValidation(
                startupServiceState,
              )
            ) {
              await setDataInAsyncStorage('wsIsRunning', 'false');
            }
          } else {
            if (hasApiKey(data_s)) {
              data_s = await clearRejectedApiAuthFromStorage(data_s);
            }
            //enable login page
            await setDataInAsyncStorage('wsStatusMessage', '');
            setEnableLoginPage(true);
            setDataInAsyncStorage('wsIsRunning', 'false');
            if (data_s.save_password === 'true') {
              const pass = await getDataFromAsyncStorage('password');
              if (
                pass !== null &&
                pass !== '' &&
                data_s.cipher_enabled !== 'true'
              ) {
                setPassword(pass);
                handleLogin(pass, data_s);
              }
            }
          }
        }

        // check for new version
        try {
          const response = await fetchTimeout(VERSION_URL);
          if (!response.ok) {
            throw new Error('Network response was not ok');
          }
          const data = await response.json();
          if (
            data &&
            appVersion &&
            shouldShowNewVersion(appVersion, data.android)
          ) {
            setNewVersionAvailable([true, data.android]);
          }
        } catch (e) {
          // Silent catch
        }

        try {
          const response = await fetchTimeout(METADATA_URL);
          if (!response.ok) {
            throw new Error('Network response was not ok');
          }
          const data = await response.json();
          if (data) {
            setDonateUrl(data.funding);
          }
        } catch (e) {
          // Silent catch
        }
      } catch (e) {
        setInItError([true, e.message]);
      } finally {
        // reset foreground service work manager status
        await setDataInAsyncStorage(
          'foreground_service_stopped_running',
          'false',
        );
      }
    };
    init();

    // cleanup
    return () => {
      disposePreview?.();
      isMountedRef.current = false;
      const clearWSStatusMessage = async () => {
        try {
          const wsIsRunning_s = await getDataFromAsyncStorage('wsIsRunning');
          if (wsIsRunning_s !== null && wsIsRunning_s === 'false') {
            await setDataInAsyncStorage('wsStatusMessage', '');
            await setDataInAsyncStorage('p2pStatusMessage', '');
          }
        } catch (error) {
          // Silent catch
        }
      };
      clearWSStatusMessage();
    };
    // The app intentionally runs this bootstrapping flow once on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Function to convert a server URL to a WebSocket URL
  const convertToWebSocketUrl = async (inputUrl, endpoint) => {
    if (!inputUrl || typeof inputUrl !== 'string') {
      throw new Error('Invalid URL provided');
    }

    inputUrl = inputUrl.trim().replace(/\/+$/, '').toLowerCase(); // Remove trailing slashes and convert to lowercase

    let wsUrl;

    if (inputUrl.startsWith('https://')) {
      wsUrl = inputUrl.replace('https://', 'wss://');
    } else if (inputUrl.startsWith('http://')) {
      wsUrl = inputUrl.replace('http://', 'ws://');
    } else {
      throw new Error(`Unsupported protocol in URL: ${inputUrl}`);
    }

    if (endpoint != null) {
      wsUrl += endpoint;
      wsUrl = wsUrl.replace(/\/+$/, '');
    }

    return wsUrl;
  };

  // Generate a PBKDF2 hash to create an encryption key.
  const hash = async (data_s, password_s) => {
    try {
      const salt = [data_s.username, password_s, data_s.salt].join('');

      const derivedKey = await new Promise((resolve, reject) => {
        pbkdf2(
          Buffer.from(password_s, 'utf8'),
          Buffer.from(salt, 'utf8'),
          Number(data_s.hash_rounds),
          32,
          'sha256',
          (err, key) => {
            if (err) {
              reject([false, err, data_s]);
            } else {
              resolve([true, key, data_s]);
            }
          },
        );
      });

      return derivedKey;
    } catch (error) {
      return [false, error, data_s];
    }
  };

  // SHA3-512 hash for password
  const stringToSHA3_512LowercaseHex = async input => {
    return sha3_512(input).toLowerCase();
  };

  const configureEncryptionKey = async (data_s, encryptionPassword) => {
    if (data_s.cipher_enabled !== 'true') {
      data_s.hashed_password = '';
      return [true, '', data_s];
    }

    if (String(data_s.sync_encryption_key || '').trim() !== '') {
      try {
        data_s.hashed_password = syncEncryptionKeyToBase64(
          data_s.sync_encryption_key,
        );
        return [true, 'Using sync encryption key', data_s];
      } catch (error) {
        return [false, error, data_s];
      }
    }

    if (!encryptionPassword) {
      return [
        false,
        'Encryption is enabled but no password or sync encryption key is configured.',
        data_s,
      ];
    }

    const hashResult = await hash(data_s, encryptionPassword);
    data_s = hashResult[2];
    if (!hashResult[0]) {
      return [false, hashResult[1], data_s];
    }
    data_s.hashed_password = hashResult[1].toString('base64');
    return [true, 'Using password-derived encryption key', data_s];
  };

  // Function to validate session
  const validateSession = async data_s => {
    try {
      const response = await fetchTimeout(data_s.server_url + VALIDATE_URL, {
        method: 'GET',
        headers: buildAuthHeaders(data_s),
      });

      const body = response.ok ? await response.text() : '';
      const state = classifySessionResponse({
        ok: response.ok,
        status: response.status,
        body,
        url: response.url,
        serverUrl: data_s.server_url,
      });
      if (state === SESSION_STATE.VALID) {
        return [
          true,
          hasApiKey(data_s)
            ? 'API key authentication is valid.'
            : 'Cookie authentication is valid.',
          state,
        ];
      }
      if (state === SESSION_STATE.REJECTED) {
        return [
          false,
          hasApiKey(data_s)
            ? 'API key authentication is not valid.'
            : 'Cookie authentication is not valid.',
          state,
        ];
      }
      return [false, 'Server error ' + response.status, state];
    } catch (error) {
      if (error.name === 'AbortError') {
        return [false, 'Error: Request timed out', SESSION_STATE.UNKNOWN];
      }
      return [false, error, SESSION_STATE.UNKNOWN];
    }
  };

  const configureServerConnection = async data_s => {
    const authHeaders = buildAuthHeaders(data_s);

    const serverModeResponse = await fetchTimeout(
      data_s.server_url + SERVER_MODE_URL,
      {
        method: 'GET',
        headers: authHeaders,
      },
    );
    if (!serverModeResponse.ok) {
      return [
        false,
        'Authenticated but unable to get server mode; Status: ' +
          serverModeResponse.status,
        data_s,
      ];
    }
    const serverModeResponseText = await serverModeResponse.text();
    data_s.server_mode = String(JSON.parse(serverModeResponseText).mode);

    if (data_s.server_mode === 'P2P') {
      data_s.maxsize = '-1';

      const stunUrlResponse = await fetchTimeout(data_s.server_url + STUN_URL, {
        method: 'GET',
        headers: authHeaders,
      });
      if (!stunUrlResponse.ok) {
        return [
          false,
          'Authenticated but unable to get stun url; Status: ' +
            stunUrlResponse.status,
          data_s,
        ];
      }
      const stunUrlResponseText = await stunUrlResponse.text();
      data_s.stun_url = String(JSON.parse(stunUrlResponseText).url);

      data_s.websocket_url = await convertToWebSocketUrl(
        data_s.server_url,
        WEBSOCKET_ENDPOINT_P2P,
      );
    } else if (data_s.server_mode === 'P2S') {
      data_s.stun_url = '';

      const maxSizeResponse = await fetchTimeout(
        data_s.server_url + MAXSIZE_URL,
        {
          method: 'GET',
          headers: authHeaders,
        },
      );
      if (!maxSizeResponse.ok) {
        return [
          false,
          'Authenticated but unable to get max size; Status: ' +
            maxSizeResponse.status,
          data_s,
        ];
      }
      const maxSizeResponseText = await maxSizeResponse.text();
      data_s.maxsize = String(JSON.parse(maxSizeResponseText).maxsize);

      data_s.websocket_url = await convertToWebSocketUrl(
        data_s.server_url,
        WEBSOCKET_ENDPOINT,
      );
    }

    return [true, 'Server connection configured.', data_s];
  };

  // Login
  const login = async (data_s, password_s, encryptionPassword) => {
    try {
      if (hasApiKey(data_s)) {
        const validResult = await validateSession(data_s);
        if (!validResult[0]) {
          return [false, validResult[1], data_s];
        }

        data_s.csrf_token = '';
        const configResult = await configureServerConnection(data_s);
        data_s = configResult[2];
        if (!configResult[0]) {
          return configResult;
        }

        const encryptionResult = await configureEncryptionKey(
          data_s,
          encryptionPassword,
        );
        data_s = encryptionResult[2];
        if (!encryptionResult[0]) {
          if (data_s.cipher_enabled === 'true') {
            return [
              false,
              'API key accepted but error configuring encryption: ' +
                encryptionResult[1],
              data_s,
            ];
          }
        }

        return [true, 'API key accepted', data_s];
      }

      // 1. Fetch the login page to get CSRF token and initial cookie
      const loginPageResponse = await fetchTimeout(
        data_s.server_url + LOGIN_URL,
        {
          method: 'GET',
        },
      );

      if (!loginPageResponse.ok) {
        const msg = `Failed to fetch login page: ${loginPageResponse.status}`;
        return [false, msg, data_s];
      }

      // parse HTML to get _csrf using react-native-html-parser
      const htmlText = await loginPageResponse.text();

      // Create a new DOM Parser instance
      const parser = new DOMParser();
      // Parse HTML
      const doc = parser.parseFromString(htmlText, 'text/html');

      // Find <input> elements and look for name="_csrf"
      const inputElements = doc.getElementsByTagName('input');
      let csrfToken = '';

      for (let i = 0; i < inputElements.length; i++) {
        const nameAttr = inputElements[i].getAttribute('name');
        if (nameAttr === '_csrf') {
          csrfToken = inputElements[i].getAttribute('value');
          break;
        }
      }

      if (csrfToken === '') {
        return [false, 'No CSRF token found in login page', data_s];
      }

      // 2. Retrieve the cookie(s) from the "Set-Cookie" header
      const setCookieHeader = loginPageResponse.headers.get('set-cookie');
      if (!setCookieHeader) {
        return [false, 'No Set-Cookie header returned from login page', null];
      }

      // 3. Prepare form data with the credentials AND the CSRF token
      const formData = new URLSearchParams();
      formData.append('username', data_s.username);
      formData.append('password', password_s);
      formData.append('_csrf', csrfToken);

      // 4. Send a POST request to the login URL with cookies + form data
      const loginResponse = await fetchTimeout(data_s.server_url + LOGIN_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: setCookieHeader, // Include the cookies from the initial GET
        },
        body: formData.toString(),
      });

      const loginResponseText = await loginResponse.text();

      // 5. Check for login success
      if (
        loginResponse.ok &&
        !loginResponseText.toLowerCase().includes('bad credentials')
      ) {
        // get CSRF token
        data_s.csrf_token = await getCSRFToken(data_s);

        const configResult = await configureServerConnection(data_s);
        data_s = configResult[2];
        if (!configResult[0]) {
          return [false, 'Login Successful but ' + configResult[1], data_s];
        }

        const encryptionResult = await configureEncryptionKey(
          data_s,
          encryptionPassword,
        );
        data_s = encryptionResult[2];
        if (!encryptionResult[0]) {
          if (data_s.cipher_enabled === 'true') {
            return [
              false,
              'Login successful but error configuring encryption: ' +
                encryptionResult[1],
              data_s,
            ];
          }
        }

        return [true, 'Login successful: ' + loginResponse.status, data_s];
      } else {
        return [false, 'Login failed: ' + loginResponse.status, data_s];
      }
    } catch (error) {
      if (error.name === 'AbortError') {
        return [false, 'Error: Request timed out', data_s];
      }
      return [false, 'Error: ' + error, data_s];
    }
  };

  // Get CSRF token
  const getCSRFToken = async data_s => {
    try {
      const response = await fetchTimeout(data_s.server_url + CSRF_URL, {
        method: 'GET',
        headers: buildAuthHeaders(data_s),
      });

      const responseData = await response.json();
      if (response.ok) {
        return responseData.token || '';
      }
    } catch (error) {
      return '';
    }
  };

  // Logout
  // Ends the server's cookie session. Best effort: the local sign-out below
  // never depends on it, so an unreachable server cannot keep the user in.
  const remoteLogout = async () => {
    if (hasApiKey(data)) {
      return '';
    }
    try {
      const formData = new URLSearchParams();
      formData.append('_csrf', await getDataFromAsyncStorage('csrf_token'));
      const response = await fetchTimeout(data.server_url + LOGOUT_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: formData.toString(),
      });
      return isLogoutSuccess({
        ok: response.ok,
        status: response.status,
        url: response.url,
        serverUrl: data.server_url,
      })
        ? ''
        : '⚠️ Signed out here; server logout failed: ' + response.status;
    } catch (error) {
      return error.name === 'AbortError'
        ? '⚠️ Signed out here; server logout timed out'
        : '⚠️ Signed out here; server logout failed: ' + error;
    }
  };

  const logout = async () => {
    setWsPageMessage('⌛ Please wait...');
    let remoteMessage = '';
    try {
      clearClipboardEvents();
      await setDataInAsyncStorage('password', '');
      if (wsIsRunning === 'true') {
        await setDataInAsyncStorage('wsIsRunning', 'false');
        setWsIsRunning('false');
      }
      remoteMessage = await remoteLogout();
    } catch (error) {
      remoteMessage = '❌ Error: ' + error;
    } finally {
      try {
        await setDataInAsyncStorage('csrf_token', '');
        await setDataInAsyncStorage('api_key', '');
        await setDataInAsyncStorage('api_client_id', '');
        await setDataInAsyncStorage('api_client_name', '');
        await setDataInAsyncStorage('sync_encryption_key', '');
      } catch (error) {
        remoteMessage = '❌ Error clearing saved login: ' + error;
      }
      setData(previous => ({
        ...previous,
        api_key: '',
        api_client_id: '',
        api_client_name: '',
        sync_encryption_key: '',
        csrf_token: '',
      }));
      try {
        // clear cookies if any
        NativeBridgeModule.clearCookies();
      } catch (error) {
        // no cookies to clear
      }
      setWsPageMessage('');
      setEnableWSPage(false);
      setEnableLoginPage(true);
      setLoginStatusMessage(remoteMessage);
    }
  };

  function sleep(ms) {
    return new Promise(res => setTimeout(res, ms));
  }

  async function pollUIFlags() {
    const POLL_KEYS = [
      'wsIsRunning',
      'wsStatusMessage',
      'server_mode',
      'p2pStatusMessage',
      'filesAvailableToDownload',
      'foreground_service_stopped_running',
      'clipboard_capture_backend',
      'shizuku_status',
    ];

    while (isMountedRef.current) {
      let latest;
      try {
        const json = NativeBridgeModule.getFlagsSync(POLL_KEYS);
        latest = JSON.parse(json);
      } catch (error) {
        await sleep(1000);
        continue;
      }

      if (latest.foreground_service_stopped_running === 'true') {
        await setDataInAsyncStorage(
          'foreground_service_stopped_running',
          'false',
        );
        await recoverForegroundService();
      }

      if (latest.wsIsRunning === 'true' || latest.wsIsRunning === 'false') {
        setWsIsRunning(latest.wsIsRunning);
      }

      if (latest.wsIsRunning === 'true') {
        setCaptureState(current =>
          current.backend === latest.clipboard_capture_backend &&
          current.shizukuStatus === latest.shizuku_status
            ? current
            : {
                backend: latest.clipboard_capture_backend,
                shizukuStatus: latest.shizuku_status,
              },
        );
        // Websocket status message
        const msg1 = latest.wsStatusMessage;
        if (shouldApplyPolledStatusMessage(msg1)) {
          setWsPageMessage(msg1);
        }

        if (latest.server_mode === 'P2P') {
          const msg2 = latest.p2pStatusMessage;
          if (msg2 !== null) {
            setWsPageP2PMessage(msg2);
          }
        }

        // Files available to download
        if (latest.filesAvailableToDownload === 'true') {
          setEnableFilesDownloadButton(true);
        } else {
          setEnableFilesDownloadButton(false);
        }
      }
      await sleep(300);
    }
  }

  // Foreground service handler
  const foregroundService = async () => {
    try {
      if ((await getDataFromAsyncStorage('enableWSButton')) === 'true') {
        await setDataInAsyncStorage('enableWSButton', 'false');
        setWsPageMessage('');
        setWsPageP2PMessage('');
        await clearFiles();
        const wsIsRunning_s = wsIsRunning === 'true' ? 'false' : 'true'; // toggle
        clearClipboardEvents();
        await setDataInAsyncStorage('wsForegroundServiceTerminated', 'false');
        await setDataInAsyncStorage('wsIsRunning', wsIsRunning_s);
        if (wsIsRunning_s === 'true') {
          //start foreground service
          await setDataInAsyncStorage('wsStatusMessage', '');
          await setDataInAsyncStorage('p2pStatusMessage', '');
          setWsPageMessage('🚀 Starting foreground service...');
          await onDisplayNotification();
          requestBackgroundExemption();
        } else {
          // Give a live runner a moment to release its transport, then stop
          // the native service regardless: a dead runner never answers.
          setWsPageMessage('⌛ Stopping foreground service...');
          await setDataInAsyncStorage('foreground_service_stopped_running', 'false');
          const stopDeadline = Date.now() + STOP_WAIT_MS;
          while (
            Date.now() < stopDeadline &&
            (await getDataFromAsyncStorage('wsForegroundServiceTerminated')) ===
              'false'
          ) {
            await new Promise(resolve => setTimeout(resolve, 100)); //100 ms
          }
          NativeBridgeModule.stopSyncService?.();
          await notifee.cancelAllNotifications();
          setWsPageMessage('');
          setWsPageP2PMessage('');
        }
        await NativeBridgeModule.clearImageCache();

        setWsIsRunning(wsIsRunning_s);
      }
    } catch (error) {
      setWsPageMessage('❌ Error: ' + error);
    } finally {
      await setDataInAsyncStorage('enableWSButton', 'true');
    }
  };

  // Watchdog recovery: start the service again only if sync is still enabled
  // at this moment, and never write the intent itself; a flag raised around a
  // Stop must not undo it.
  const recoverForegroundService = async () => {
    try {
      if ((await getDataFromAsyncStorage('wsIsRunning')) !== 'true') {
        return;
      }
      await onDisplayNotification();
    } catch (error) {
      setWsPageMessage('❌ Error: ' + error);
    }
  };

  // The user's Restart button: an explicit request to run sync.
  const restartForegroundService = async () => {
    try {
      if ((await getDataFromAsyncStorage('enableWSButton')) === 'true') {
        await setDataInAsyncStorage('enableWSButton', 'false');
        setWsPageMessage('Restarting foreground service...');
        setWsPageP2PMessage('');
        clearClipboardEvents();
        await clearFiles();
        await setDataInAsyncStorage('wsForegroundServiceTerminated', 'false');
        await setDataInAsyncStorage('wsIsRunning', 'true');
        await setDataInAsyncStorage('wsStatusMessage', '');
        await setDataInAsyncStorage('p2pStatusMessage', '');
        setWsIsRunning('true');
        await onDisplayNotification();
        requestBackgroundExemption();
        await NativeBridgeModule.clearImageCache();
      }
    } catch (error) {
      setWsPageMessage('❌ Error: ' + error);
    } finally {
      await setDataInAsyncStorage('enableWSButton', 'true');
    }
  };

  const applyRuntimeSettings = async () => {
    try {
      setWsPageMessage('Saving settings...');
      await setAsyncStorage(data);
      if (data.enable_periodic_checks === 'false') {
        NativeBridgeModule.stopWorkManager();
      } else {
        NativeBridgeModule.startWorkManager();
      }
      if (
        data.enable_shizuku_clipboard_backend === 'true' &&
        ShizukuClipboard?.getStatus &&
        ShizukuClipboard?.requestPermission
      ) {
        const shizukuStatus = await ShizukuClipboard.getStatus();
        if (shizukuStatus?.status !== 'connected') {
          await ShizukuClipboard.requestPermission();
        }
      }
      setWsPageMessage('✅ Settings saved');
    } catch (error) {
      setWsPageMessage('❌ Error saving settings: ' + error);
    }
  };

  /* Loading Page Handlers */
  // State to manage loading page visibility
  const [enableLoadingPage, setEnableLoadingPage] = useState(true);

  // State to manage loading page message
  const [loadingPageMessage, setLoadingPageMessage] = useState('Loading...');

  /* Login Page Handlers */
  // State to manage login page visibility
  const [enableLoginPage, setEnableLoginPage] = useState(false);

  // State to manage visibility of extra config fields
  const [showExtraConfig, setShowExtraConfig] = useState(false);

  // State to manage login status message
  const [loginStatusMessage, setLoginStatusMessage] = useState('');

  // password
  const [password, setPassword] = useState('');

  // Function to handle input changes in the login form
  const handleInputChange = (field, value) => {
    try {
      setData(prevData => ({
        ...prevData,
        [field]: value,
      }));
    } catch (e) {
      setLoginStatusMessage('❌ Error: ' + e);
    }
  };

  // Function to handle login button press
  const handleLogin = async (pass = null, data_s_c = null) => {
    try {
      setLoginStatusMessage('⌛ Please wait...');

      // clear cookies if any
      await NativeBridgeModule.clearCookies();

      let password_s = null;
      let rawPassword = '';
      const typedPassword = pass === null ? password : '';
      const usesPasswordlessApiKey =
        hasApiKey(data_s_c || data) &&
        String((data_s_c || data).sync_encryption_key || '').trim() !== '';
      let encryptionPassword = '';
      if (pass === null && typedPassword !== '') {
        rawPassword = typedPassword;
        password_s = await stringToSHA3_512LowercaseHex(typedPassword);
        encryptionPassword = typedPassword;
      } else if (pass === null && !usesPasswordlessApiKey) {
        password_s = await stringToSHA3_512LowercaseHex('');
      } else {
        // saved password
        password_s = pass;
      }

      // synchronous data instead of state hook data for instant updates
      let data_s;
      if (data_s_c !== null) {
        data_s = data_s_c;
      } else {
        data_s = { ...data };
      }

      // remove trailing slashes in server_url
      data_s.server_url = data_s.server_url.replace(/\/+$/, '');

      if (rawPassword && hasApiKey(data_s)) {
        const validResult = await validateSession(data_s);
        if (validResult[2] === SESSION_STATE.REJECTED) {
          data_s = await clearRejectedApiAuthFromStorage(data_s);
        }
      }

      if (!hasApiKey(data_s) && rawPassword) {
        try {
          data_s = await enrollClient(
            data_s,
            rawPassword,
            fetchTimeout,
            NativeBridgeModule,
          );
          password_s = null;
          encryptionPassword = '';
        } catch (error) {
          setPassword('');
          setLoginStatusMessage('❌ Client enrollment failed: ' + error);
          return;
        }
      }

      let iteration = 0;
      let loginResult;
      do {
        iteration++;
        loginResult = await login(data_s, password_s, encryptionPassword);
      } while (!loginResult[0] && iteration < MAX_LOGIN_AUTO_RETRY);

      data_s = loginResult[2];
      if (!loginResult[0]) {
        setPassword('');
        setLoginStatusMessage(['❌ ', loginResult[1]].join(''));
      } else {
        setLoginStatusMessage(['✅ ', loginResult[1]].join(''));

        // Stop periodic checks work manager notification (if disabled)
        if (data_s.enable_periodic_checks === 'false') {
          NativeBridgeModule.stopWorkManager();
        }

        // Save password in async storage
        if (data_s.save_password === 'true' && password_s) {
          await setDataInAsyncStorage('password', password_s);
        }
        // Remove password from memory
        setPassword('');
        password_s = '';

        // Save data in async storage
        await setAsyncStorage(data_s);

        // Save data_s in data state hook
        setData(data_s);

        // Navigation to the websocket screen
        setEnableLoginPage(false);
        setEnableWSPage(true);
        setWsPageMessage('');
        setWsPageP2PMessage('');
      }
    } catch (e) {
      setLoginStatusMessage('❌ Error: ' + e);
    }
  };

  /* Websocket Page Handlers */
  // State to manage websocket page visibility
  const [enableWSPage, setEnableWSPage] = useState(false);
  const [showSettingsPage, setShowSettingsPage] = useState(false);
  const [uiPreviewMode, setUiPreviewMode] = useState('');

  // State to manage websocket status
  const [wsIsRunning, setWsIsRunning] = useState('false');
  const [captureState, setCaptureState] = useState({
    backend: null,
    shizukuStatus: null,
  });

  // State to manage websocket page message
  const [wsPageMessage, setWsPageMessage] = useState('');

  // State to manage websocket page p2p message
  const [wsPageP2PMessage, setWsPageP2PMessage] = useState('');

  // files download button
  const [enableFilesDownloadButton, setEnableFilesDownloadButton] =
    useState(false);

  // download files
  const downloadFiles = async () => {
    try {
      if (
        (await getDataFromAsyncStorage('filesAvailableToDownload')) === 'true'
      ) {
        const res = await pickDirectory();
        await setDataInAsyncStorage('dirPath', res.uri);
        await setDataInAsyncStorage('downloadFiles', 'true');
      } else {
        setEnableFilesDownloadButton(false);
      }
    } catch (e) {
      if (!isCancel(e)) {
        Alert.alert('Error', 'Unknown error: ' + JSON.stringify(e));
      }
    }
  };

  const renderLoginExtraConfigField = key => {
    switch (key) {
      case 'hash_rounds':
        return (
          <View style={styles.row} key={key}>
            <Text style={styles.label}>Hash Rounds:</Text>
            <TextInput
              style={styles.input}
              value={data.hash_rounds}
              onChangeText={text =>
                handleInputChange(
                  'hash_rounds',
                  isNaN(Number(text)) ? data.hash_rounds : text.trim(),
                )
              }
            />
          </View>
        );
      case 'salt':
        return (
          <View style={styles.row} key={key}>
            <Text style={styles.label}>Salt:</Text>
            <TextInput
              style={styles.input}
              value={data.salt}
              onChangeText={text => handleInputChange('salt', text)}
              autoCapitalize="none"
            />
          </View>
        );
      case 'save_password':
        return (
          <View style={styles.row} key={key}>
            <Text style={styles.label}>
              Store Password Locally (not recommended; only works if encryption
              is disabled):
            </Text>
            <CheckBox
              value={data.save_password === 'true' ? true : false}
              onValueChange={newValue =>
                handleInputChange('save_password', String(newValue))
              }
            />
          </View>
        );
      case 'api_key':
        return (
          <View style={styles.row} key={key}>
            <Text style={styles.label}>API Key (optional):</Text>
            <TextInput
              style={styles.input}
              value={data.api_key}
              onChangeText={text => handleInputChange('api_key', text.trim())}
              secureTextEntry
              autoCapitalize="none"
            />
          </View>
        );
      case 'api_client_name':
        return (
          <View style={styles.row} key={key}>
            <Text style={styles.label}>API Client Name:</Text>
            <TextInput
              style={styles.input}
              value={data.api_client_name}
              onChangeText={text => handleInputChange('api_client_name', text)}
              autoCapitalize="none"
            />
          </View>
        );
      case 'sync_encryption_key':
        return (
          <View style={styles.row} key={key}>
            <Text style={styles.label}>Sync Encryption Key:</Text>
            <TextInput
              style={styles.input}
              value={data.sync_encryption_key}
              onChangeText={text =>
                handleInputChange('sync_encryption_key', text.trim())
              }
              secureTextEntry
              autoCapitalize="none"
            />
          </View>
        );
      default:
        return null;
    }
  };

  // view
  if (initError[0]) {
    return (
      <SafeAreaView
        style={{
          flex: 1,
          paddingTop: StatusBar.currentHeight,
          justifyContent: 'center',
          alignItems: 'center',
        }}
      >
        <View style={styles.loadingContainer}>
          <Text style={styles.appTitle}>{APP_NAME}</Text>
          <View style={styles.loadingBottomContainer}>
            <Text style={styles.loadingText}>Init Error: {initError[1]}</Text>
          </View>
        </View>
      </SafeAreaView>
    );
  }
  return (
    <SafeAreaView style={styles.safeArea}>
      {uiPreviewMode ? (
        <Text style={styles.previewLabel}>UI preview - sample data</Text>
      ) : null}
      {/* Loading Page */}
      {enableLoadingPage && (
        <View style={styles.loadingContainer}>
          <Text style={styles.appTitle}>{APP_NAME}</Text>
          <View style={styles.loadingBottomContainer}>
            <Text style={styles.loadingText}>{loadingPageMessage}</Text>
            <ActivityIndicator size="large" />
          </View>
        </View>
      )}
      {/* Login Page */}
      {enableLoginPage && (
        <ScrollView contentContainerStyle={styles.container}>
          <Image
            source={require('./assets/brand.png')}
            style={{ width: 58, height: 58, marginBottom: 18 }}
          />
          <Text style={styles.appTitle}>{APP_NAME}</Text>
          <View style={styles.row}>
            <Text style={styles.label}>Username:</Text>
            <TextInput
              style={styles.input}
              value={data.username}
              onChangeText={text => handleInputChange('username', text)}
              autoCapitalize="none"
            />
          </View>
          <View style={styles.row}>
            <Text style={styles.label}>Password:</Text>
            <TextInput
              style={styles.input}
              value={password}
              onChangeText={text => setPassword(text)}
              secureTextEntry
              autoCapitalize="none"
            />
          </View>
          <View style={styles.row}>
            <Text style={styles.label}>Server URL:</Text>
            <TextInput
              style={styles.input}
              value={data.server_url}
              onChangeText={text =>
                handleInputChange('server_url', text.trim())
              }
              autoCapitalize="none"
            />
          </View>
          <View style={styles.row}>
            <Text style={styles.label}>Enable Encryption (recommended):</Text>
            <CheckBox
              value={data.cipher_enabled === 'true' ? true : false}
              onValueChange={newValue =>
                handleInputChange('cipher_enabled', String(newValue))
              }
            />
          </View>

          {/* Display login status message */}
          {loginStatusMessage !== '' && (
            <Text style={styles.message}>{loginStatusMessage}</Text>
          )}

          {/* Login Button */}
          <TouchableOpacity
            style={styles.loginButton}
            onPress={() => {
              handleLogin(null, null);
            }}
          >
            <Text style={styles.loginButtonText}>Sign in</Text>
          </TouchableOpacity>

          {/* Toggle Extra Config as Text */}
          <TouchableOpacity
            onPress={() => setShowExtraConfig(!showExtraConfig)}
          >
            <Text style={styles.linkText}>
              {showExtraConfig ? 'Hide Login Options' : 'Login Options'}
            </Text>
          </TouchableOpacity>

          {/* Extra Config Fields (conditionally rendered) */}
          {showExtraConfig && (
            <>{LOGIN_EXTRA_CONFIG_KEYS.map(renderLoginExtraConfigField)}</>
          )}
          {/* Footer */}
          <View style={styles.footerContainer}>
            <TouchableOpacity
              style={styles.spacing}
              onPress={() => Linking.openURL(GITHUB_URL)}
            >
              <Text style={styles.footerText}>GITHUB</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.spacing}
              onPress={() => Linking.openURL(HELP_URL)}
            >
              <Text style={styles.footerText}>HELP</Text>
            </TouchableOpacity>
            {donateUrl && (
              <TouchableOpacity
                style={styles.spacing}
                onPress={() => Linking.openURL(donateUrl)}
              >
                <Text style={styles.footerText}>DONATE</Text>
              </TouchableOpacity>
            )}
          </View>
        </ScrollView>
      )}

      {/* websocket page */}
      {enableWSPage && showSettingsPage && (
        <SettingsPage
          data={data}
          handleInputChange={handleInputChange}
          applyRuntimeSettings={applyRuntimeSettings}
          openBatteryOptimizationSettings={async () =>
            await notifee.openBatteryOptimizationSettings()
          }
          openPowerManagerSettings={async () =>
            await notifee.openPowerManagerSettings()
          }
          onBack={() => setShowSettingsPage(false)}
        />
      )}
      {enableWSPage && !showSettingsPage && (
        <ConnectedWorkspace
          initialView={uiPreviewMode === 'health' ? 'health' : 'history'}
          running={wsIsRunning === 'true'}
          data={data}
          captureState={captureState}
          message={wsPageMessage}
          peerMessage={wsPageP2PMessage}
          onSettings={() => setShowSettingsPage(true)}
          onToggleService={foregroundService}
          onRestart={restartForegroundService}
          onLogout={logout}
          filesAvailable={enableFilesDownloadButton}
          onDownload={downloadFiles}
          updateVersion={newVersionAvailable[0] ? newVersionAvailable[1] : null}
          onUpdate={() => Linking.openURL(RELEASE_URL)}
          appVersion={appVersion}
          helpUrl={HELP_URL}
          githubUrl={GITHUB_URL}
          donateUrl={donateUrl}
        />
      )}
    </SafeAreaView>
  );
}

// view styles
const styles = StyleSheet.create({
  previewLabel: {
    color: C.pending,
    fontSize: 12,
    paddingHorizontal: 20,
    paddingVertical: 5,
  },
  safeArea: {
    backgroundColor: C.background,
    flex: 1,
    paddingTop: StatusBar.currentHeight,
  },
  container: {
    padding: 20,
    paddingTop: 28,
  },
  connectedContainer: {
    backgroundColor: '#303030',
    padding: 20,
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  appTitle: {
    color: C.text,
    fontSize: 26,
    fontWeight: '600',
    textAlign: 'left',
    paddingBottom: 20,
  },
  websocketHeader: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 24,
  },
  websocketTitle: {
    flex: 1,
    paddingBottom: 0,
    paddingHorizontal: 10,
    textAlign: 'center',
  },
  headerIconSlot: {
    alignItems: 'center',
    height: 42,
    justifyContent: 'center',
    width: 42,
  },
  headerIconButton: {
    alignItems: 'center',
    backgroundColor: '#202124',
    borderRadius: 5,
    height: 42,
    justifyContent: 'center',
    width: 42,
  },
  headerSettingsButton: {
    backgroundColor: '#202124',
    borderRadius: 5,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  headerSettingsButtonActive: {
    backgroundColor: '#005c78',
  },
  headerSettingsButtonText: {
    color: 'white',
    fontSize: 14,
    fontWeight: 'bold',
  },
  connectedContent: {
    alignItems: 'center',
    width: '100%',
  },
  serviceActionsColumn: {
    alignItems: 'center',
    width: '100%',
  },
  connectedActionButton: {
    alignItems: 'center',
    alignSelf: 'center',
    borderRadius: 5,
    flexDirection: 'row',
    gap: 8,
    justifyContent: 'center',
    marginVertical: 8,
    maxWidth: 340,
    minHeight: 44,
    minWidth: 160,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  connectedActionButtonText: {
    color: 'white',
    flexShrink: 1,
    fontSize: 16,
    textAlign: 'center',
  },
  secondaryActions: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    justifyContent: 'center',
    width: '100%',
  },
  startButton: {
    backgroundColor: 'green',
    minWidth: 180,
  },
  stopButton: {
    backgroundColor: '#800020',
    minWidth: 180,
  },
  restartButton: {
    backgroundColor: '#005c78',
  },
  logoutButton: {
    backgroundColor: '#800020',
  },
  downloadButton: {
    backgroundColor: '#4bab4e',
  },
  loadingBottomContainer: {
    position: 'absolute',
    bottom: 30,
    alignItems: 'center',
  },
  loadingText: {
    marginBottom: 10,
    fontSize: 16,
    color: C.muted,
  },
  row: {
    flexDirection: 'column',
    alignItems: 'stretch',
    marginBottom: 18,
  },
  label: {
    color: C.text,
    marginBottom: 7,
    fontSize: 16,
  },
  input: {
    fontSize: 16,
    borderWidth: 1,
    borderColor: C.line,
    backgroundColor: C.field,
    color: C.text,
    padding: 12,
    minHeight: 48,
    borderRadius: 5,
  },
  loginButton: {
    backgroundColor: C.accent,
    minHeight: 48,
    padding: 10,
    borderRadius: 5,
    alignItems: 'center',
    marginVertical: 10,
  },
  secondaryButton: {
    alignItems: 'center',
    alignSelf: 'center',
    backgroundColor: '#005c78',
    borderRadius: 5,
    marginTop: 10,
    maxWidth: 320,
    minWidth: 180,
    padding: 10,
  },
  loginButtonText: {
    color: C.buttonInk,
    fontSize: 16,
  },
  linkText: {
    color: C.accent,
    textDecorationLine: 'underline',
    textAlign: 'center',
    marginVertical: 10,
    fontSize: 18,
  },
  message: {
    color: C.muted,
    textAlign: 'center',
    marginVertical: 12,
    fontSize: 16,
  },
  serviceButton: {
    padding: 10,
    borderRadius: 5,
    alignItems: 'center',
    marginVertical: 10,
  },
  instructionsContainer: {
    marginTop: 40,
    paddingHorizontal: 10,
  },
  instructionsHeader: {
    fontWeight: 'bold',
    fontSize: 18,
    textAlign: 'center',
    marginBottom: 20,
  },
  instructionBlock: {
    marginTop: 15,
  },
  instructionTitle: {
    fontWeight: 'bold',
    marginBottom: 5,
    fontSize: 16,
  },
  instructionText: {
    fontSize: 14,
    lineHeight: 20,
  },
  instructionSteps: {
    marginTop: 10,
    marginLeft: 15,
  },
  footerContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 50,
    marginBottom: 10,
    flexWrap: 'wrap',
  },
  footerText: {
    fontSize: 16,
    color: C.muted,
    marginTop: 5,
  },
  spacing: {
    marginHorizontal: 12,
    minHeight: 44,
    justifyContent: 'center',
  },
});
