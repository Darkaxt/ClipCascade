/* global TextEncoder, TextDecoder */
import {
  NativeEventEmitter,
  NativeModules,
  DeviceEventEmitter,
  Alert,
} from 'react-native';

import notifee, { AndroidImportance } from '@notifee/react-native';
import { Client } from '@stomp/stompjs';
import * as encoding from 'text-encoding'; //do not remove this (polyfills for TextEncoder/TextDecoder stompjs)
import { xxHash32 } from 'js-xxhash';
import AesGcmCrypto from 'react-native-aes-gcm-crypto';
import { Buffer } from 'buffer';
import {
  RTCPeerConnection,
  RTCIceCandidate,
  RTCSessionDescription,
} from 'react-native-webrtc';
import Clipboard from '@react-native-clipboard/clipboard';

import {
  setDataInAsyncStorage,
  getDataFromAsyncStorage,
  getMultipleDataFromAsyncStorage,
  clearAsyncStorage,
} from './AsyncStorageManagement';
import {
  normalizeRuntimeSettings,
  resolveClipboardLimit,
  shouldRestartDisconnectedStomp,
} from './ServiceHealth';
import {
  appendClipboardEvent,
  clearClipboardEvents,
  updateClipboardEventStatus,
} from './ClipboardEventLog';
import {
  clearClipboardEchoSuppression,
  isLocalClipboardImageUri,
} from './ClipboardEchoSuppression';
import { createFragmentAssembler, splitUtf8Fragments } from './P2PFragments';
import { disambiguateFileName } from './ClipboardFileNames';
import { createClipboardDuplicateSuppression } from './ClipboardDuplicateSuppression';
import { createClipboardDelivery, hasClipboardDelivery } from './ClipboardDelivery';
import { consumeLocalClipboardReplay } from './LocalClipboardReplay';
import {
  createSafeKeyStore,
  deleteSafeKeyStoreValue,
  getSafeKeyStoreValue,
  setSafeKeyStoreValue,
} from './SafeKeyStore';
import {
  getClipboardCaptureStatusMessage,
  getClipboardCaptureUnavailableMessage,
  isClipboardCaptureStatusMessageClearableOnRecovery,
  isClipboardCaptureUnavailableStatusMessage,
  resolveClipboardCaptureProvider,
  resolveShizukuStartupStatus,
  SHIZUKU_BOOT_GRACE_HEALTH_CHECKS,
  SHIZUKU_STATUS,
  SHIZUKU_URI_ACCESS_UNAVAILABLE_STATUS_MESSAGE,
  shouldRetryPausedShizukuCapture,
} from './ClipboardCaptureProvider';
import { buildStompConnectHeaders, buildWebSocketOptions } from './AuthConfig';
import { createForegroundServiceLifecycle } from './ForegroundServiceLifecycle';
import { createStompTransportConfig } from './StompTransportConfig';
import { restartStompClient } from './StompRestart';
import {
  ACTIVE_STOMP_HEARTBEAT_MS,
  isStompScreenIdle,
  nextStompHeartbeat,
  shouldAnnounceConnectionLost,
  stompRetryPolicy,
  trackScreenOffSince,
} from './StompHeartbeatPolicy';
import { attachClientHealth, reportClipboardDetected } from './ClientHealth';
import { getInstalledAppVersion } from './AppVersion';
import { registerClipboardResender, notifyClipboardResendState } from './ClipboardResend';

const STOMP_RECOVERY_CHECK_INTERVAL_MS = 60000;
// A share queued natively while the runner was not ready is sent only if it
// becomes sendable within this time; otherwise the user is told.
const PENDING_SHARE_MAX_AGE_MS = 120000;
const P2P_RECEIVE_HARD_CAP_BYTES = 256 * 1024 * 1024;
const P2P_INCOMPLETE_TRANSFER_TTL_MS = 60000;
const foregroundServiceLifecycle = createForegroundServiceLifecycle();

function cleanupClipboardListeners() {
  DeviceEventEmitter.removeAllListeners('SHARED_PENDING');
  DeviceEventEmitter.removeAllListeners('onClipboardChange');
  DeviceEventEmitter.removeAllListeners('onShizukuStatusChange');
}

function logServiceLifecycle(message, details = undefined) {
  if (details === undefined) {
    console.log(`ClipCascade ForegroundService: ${message}`);
  } else {
    console.log(`ClipCascade ForegroundService: ${message}`, details);
  }
}

function warnServiceLifecycle(message, details = undefined) {
  if (details === undefined) {
    console.warn(`ClipCascade ForegroundService: ${message}`);
  } else {
    console.warn(`ClipCascade ForegroundService: ${message}`, details);
  }
}

// Stop the native sync service (and with it the foreground notification).
function stopNativeSyncService() {
  try {
    NativeModules.NativeBridgeModule?.stopSyncService?.();
  } catch (error) {
    warnServiceLifecycle('failed to stop native sync service', error);
  }
}

// The runner is registered when this module loads, so a cold start by the
// native service (START_STICKY after the process was killed) finds it.
let syncTaskEntry = null;
{
  // Constants
  const SUBSCRIPTION_DESTINATION = '/user/queue/cliptext';
  const SEND_DESTINATION = '/app/cliptext';
  const RECONNECT_WS_TIMER = 10000; // 10 seconds
  const HEARTBEAT_INTERVAL = 20000; // 20 seconds
  // P2S STOMP heartbeat follows StompHeartbeatPolicy (long while the screen is off).
  const FRAGMENT_SIZE = 15360; // 15 KiB

  // forground service
  foregroundServiceLifecycle.register(
    callback => {
      syncTaskEntry = callback;
    },
    async (taskData, serviceRun) => {
      let releaseResender;
      let cleanupTransport = null;
      let failed = false;
      // Set once the share queue exists; reports shares taken but not sent.
      let reportUnsentShares = null;
      try {
        logServiceLifecycle('foreground callback started', {
          launchReason: taskData?.launchReason,
        });
        const { NativeBridgeModule, ClipboardListener, ShizukuClipboard } =
          NativeModules;
        const healthPhase = phase => {
          NativeBridgeModule.setServiceHealthPhase?.(phase);
        };
        healthPhase('initializing');
        await setDataInAsyncStorage('foreground_service_stopped_running', 'false');
        try {
          NativeBridgeModule.clearInactiveServiceNotification?.();
        } catch (error) {
          warnServiceLifecycle('failed to clear inactive service notification', error);
        }
        const textEncoder = new TextEncoder();
        clearClipboardEvents();
        await clearClipboardEchoSuppression({
          setValue: setDataInAsyncStorage,
        });
        cleanupClipboardListeners();
        try {
          await ClipboardListener.stopListening();
        } catch (error) {
          // no-op
        }
        try {
          await ShizukuClipboard?.stopListening?.();
        } catch (error) {
          // no-op
        }

        const clipboardDuplicateSuppression =
          createClipboardDuplicateSuppression();
        let files_in_memory = null;
        let websocket_status_notification_toggle = false;
        let p2pMsg = null; // p2p status message

        let stompClient = null;
        let stompDisconnectedSince = null;
        let lastStompRecoveryAt = 0;
        let stompHeartbeatMs = ACTIVE_STOMP_HEARTBEAT_MS;
        let screenOffSince = null;
        let stompScreenIdle = false;
        let stompWokeAt = null;
        let stompRecoveryIntervalMs = STOMP_RECOVERY_CHECK_INTERVAL_MS;
        let intentionalStompReconnect = false;
        let wsSignalingClient = null;
        let sendClipBoardP2S = null;
        let sendClipBoardP2P = null;
        let stopServicesP2S = null;
        let stopServicesP2P = null;
        let isResendConnected = () => false;
        let getP2PStatusMessage = null;
        let isP2PStatusMsgChanged = false;
        let expireP2PFragments = null;

        // get data from async storage
        const initialSettings = await getMultipleDataFromAsyncStorage([
          'websocket_url',
          'cipher_enabled',
          'maxsize',
          'server_mode',
          'stun_url',
          'enable_image_sharing',
          'enable_file_sharing',
          'enable_shizuku_clipboard_backend',
          'enable_websocket_status_notification',
          'max_clipboard_size_local_limit_bytes',
          'api_key',
        ]);

        const {
          websocket_url,
          cipher_enabled,
          maxsize: maxsizeStr,
          server_mode,
          stun_url,
          enable_image_sharing,
          enable_file_sharing,
          enable_shizuku_clipboard_backend,
          enable_websocket_status_notification,
          max_clipboard_size_local_limit_bytes: maxClipboardLimitStr,
          api_key,
        } = initialSettings;
        logServiceLifecycle('loaded initial settings', {
          server_mode,
          cipher_enabled,
          enable_image_sharing,
          enable_file_sharing,
          enable_shizuku_clipboard_backend,
          enable_websocket_status_notification,
          maxClipboardLimitStr,
          hasApiKey: Boolean(api_key),
          hasWebsocketUrl: Boolean(websocket_url),
        });

        const maxsize = Number(maxsizeStr);
        let runtimeSettings = {
          enable_shizuku_clipboard_backend:
            enable_shizuku_clipboard_backend || 'false',
          enable_image_sharing,
          enable_file_sharing,
          enable_websocket_status_notification,
          max_clipboard_size_local_limit_bytes: resolveClipboardLimit(
            maxClipboardLimitStr,
            maxsize,
          ),
        };
        const authSettings = { api_key };

        // encrption
        const encrypt = async plainText => {
          try {
            const encryptedData = await AesGcmCrypto.encrypt(
              plainText,
              false,
              await getDataFromAsyncStorage('hashed_password'),
            );
            return JSON.stringify({
              nonce: Buffer.from(encryptedData.iv, 'hex').toString('base64'),
              ciphertext: encryptedData.content,
              tag: Buffer.from(encryptedData.tag, 'hex').toString('base64'),
            });
          } catch (e) {
            throw new Error('Failed to encrypt: ' + e);
          }
        };

        // decryption
        const decrypt = async encryptedData => {
          try {
            const plainText = await AesGcmCrypto.decrypt(
              encryptedData['ciphertext'],
              await getDataFromAsyncStorage('hashed_password'),
              Buffer.from(encryptedData['nonce'], 'base64').toString('hex'),
              Buffer.from(encryptedData['tag'], 'base64').toString('hex'),
              false,
            );
            return plainText;
          } catch (e) {
            throw new Error('Failed to decrypt: ' + e);
          }
        };

        // hash clipboard content
        const hashCB = async (input, seed = 0) => {
          return String(xxHash32(input, seed));
        };

        //check if clipboard content changed
        const newCB = async hcb => {
          return clipboardDuplicateSuppression.accept(hcb);
        };
        const clipboardDelivery = createClipboardDelivery();

        const calculateBase64DecodedLength = async base64Str => {
          // Calculates the decoded byte length of a Base64-encoded string.
          const n = base64Str.length;
          const padding = (base64Str.match(/=/g) || []).length;
          return 3 * (n / 4) - padding;
        };

        const getOutboundFilePaths = clipContent =>
          String(clipContent)
            .split(',')
            .filter(item => item.trim() !== '');

        const getOutboundClipboardMetadata = async (
          clipContent,
          type_ = 'text',
        ) => {
          try {
            if (type_ === 'image' && typeof clipContent === 'string') {
              return {
                sizeBytes: Number(
                  await NativeBridgeModule.getFileSize(clipContent),
                ),
              };
            }

            if (type_ === 'files' && typeof clipContent === 'string') {
              const filePaths = getOutboundFilePaths(clipContent);
              const fileNames = [];
              for (const filePath of filePaths.slice(0, 3)) {
                fileNames.push(await NativeBridgeModule.getFileName(filePath));
              }

              return {
                fileCount: filePaths.length,
                fileNames,
              };
            }
          } catch (error) {
            return {};
          }

          return {};
        };

        const getInboundClipboardMetadata = async (
          clipContent,
          type_ = 'text',
        ) => {
          try {
            if (type_ === 'image') {
              return {
                sizeBytes: await calculateBase64DecodedLength(clipContent),
              };
            }

            if (type_ === 'files') {
              const files = JSON.parse(clipContent);
              let sizeBytes = 0;
              for (const fileName in files) {
                sizeBytes += await calculateBase64DecodedLength(
                  files[fileName],
                );
              }

              return {
                fileCount: Object.keys(files).length,
                fileNames: Object.keys(files).slice(0, 3),
                sizeBytes,
              };
            }
          } catch (error) {
            return {};
          }

          return {};
        };

        const appendActivityEvent = async ({
          direction,
          type = 'text',
          status,
          content,
          metadata = {},
          operationKey,
        }) => {
          if (direction.toLowerCase() === 'outbound' && status === 'Detected') {
            reportClipboardDetected(stompClient, type);
          }
          appendClipboardEvent({
            direction: direction.toLowerCase(),
            type,
            status,
            content: type === 'text' ? content : undefined,
            metadata,
            operationKey,
          });
        };

        const appendActivityError = async (direction, type_, error) => {
          await appendActivityEvent({
            direction,
            type: type_,
            status: 'Error',
            metadata: {
              statusDetail: String(error),
            },
          });
        };

        // Encode the selected files as { uniqueName: base64 }. Two files with
        // the same basename from different folders both survive.
        const encodeOutboundFiles = async clipContent => {
          const temp = createSafeKeyStore();
          const usedNames = new Set();
          for (const file_path of getOutboundFilePaths(clipContent)) {
            const name = disambiguateFileName(
              await NativeBridgeModule.getFileName(file_path),
              usedNames,
            );
            temp[name] = await NativeBridgeModule.getFileAsBase64(file_path);
          }
          return JSON.stringify(temp);
        };

        // generate uuid
        const generateUuid = async () => {
          return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
            const r = (Math.random() * 16) | 0;
            const v = c === 'x' ? r : (r & 0x3) | 0x8;
            return v.toString(16);
          });
        };

        const p2pStatusMessageChanged = async () => {
          isP2PStatusMsgChanged = true;
        };

        // validate clipboard size
        const validateClipboardSize = async (clipContent, type, direction) => {
          let clipContentByteLength = 0;
          if (type === 'text') {
            clipContentByteLength = Buffer.byteLength(clipContent, 'utf8');
          } else if (type === 'image') {
            if (
              direction.toLowerCase() === 'outbound' &&
              typeof clipContent === 'string'
            ) {
              clipContentByteLength = Number(
                await NativeBridgeModule.getFileSize(clipContent),
              );
            } else if (direction.toLowerCase() === 'inbound') {
              clipContentByteLength = await calculateBase64DecodedLength(
                clipContent,
              );
            }
          } else if (type === 'files') {
            if (
              direction.toLowerCase() === 'outbound' &&
              typeof clipContent === 'string'
            ) {
              const file_paths = clipContent
                .split(',')
                .filter(item => item.trim() !== '');
              for (const file_path of file_paths) {
                clipContentByteLength += Number(
                  await NativeBridgeModule.getFileSize(file_path),
                );
              }
            } else if (direction.toLowerCase() === 'inbound') {
              let files = JSON.parse(clipContent);
              for (const file in files) {
                clipContentByteLength += await calculateBase64DecodedLength(
                  files[file],
                );
              }
            }
          } else {
            return false;
          }

          if (server_mode === 'P2S') {
            if (
              clipContentByteLength <= maxsize &&
              clipContentByteLength <=
                runtimeSettings.max_clipboard_size_local_limit_bytes
            ) {
              return true;
            }
            await setDataInAsyncStorage(
              'wsStatusMessage',
              '⚠️ ' +
                direction +
                ' clipboard ignored: size (' +
                clipContentByteLength +
                ' bytes) exceeds limits; Server max size (' +
                maxsize +
                ' bytes) or Local max size (' +
                runtimeSettings.max_clipboard_size_local_limit_bytes +
                ' bytes)',
            );
          } else if (server_mode === 'P2P') {
            if (
              runtimeSettings.max_clipboard_size_local_limit_bytes < 0 ||
              clipContentByteLength <=
                runtimeSettings.max_clipboard_size_local_limit_bytes
            ) {
              return true;
            }

            p2pMsg =
              '⚠️ ' +
              direction +
              ' clipboard ignored: size (' +
              clipContentByteLength +
              ' bytes) exceeds limits; Local max size (' +
              runtimeSettings.max_clipboard_size_local_limit_bytes +
              ' bytes)';
            await p2pStatusMessageChanged();
          }

          await appendActivityEvent({
            direction,
            type,
            status: 'Ignored',
            content: clipContent,
            metadata: {
              sizeBytes: clipContentByteLength,
              statusDetail:
                'Size ' +
                clipContentByteLength +
                ' bytes exceeds configured limit',
            },
          });

          return false;
        };

        // Shared content (Share sheet / Process Text). The native side queues
        // each share and emits a payload-free SHARED_PENDING; the runner takes
        // the queue below.
        const SHARE_TYPES = {
          SHARED_TEXT: { key: 'text', type: 'text' },
          SHARED_IMAGE: { key: 'image', type: 'image' },
          SHARED_FILES: { key: 'files', type: 'files' },
        };

        const handleSharedContent = async (type_, clipContent) => {
          try {
            if (!clipContent) {
              return;
            }
            await appendActivityEvent({
              direction: 'outbound',
              type: type_,
              status: 'Detected',
              content: type_ === 'text' ? clipContent : undefined,
              metadata:
                type_ === 'text'
                  ? {}
                  : await getOutboundClipboardMetadata(clipContent, type_),
            });
            if (type_ === 'text') {
              Clipboard.setString(clipContent);
            }
            await sendClipBoard(clipContent, type_);
          } catch (e) {
            await setDataInAsyncStorage(
              'wsStatusMessage',
              '❌ Outbound Error: ' + e,
            );
            await appendActivityError('outbound', type_, e);
          }
        };

        // Queued shares wait here until the transport can send them.
        let heldShares = [];
        let sharesReady = false;
        let shareTakeChain = Promise.resolve();
        let shareProcessing = null;
        const showShareNotSentNotification = async () => {
          await notifee.displayNotification({
            title: 'Share not sent: ClipCascade was not ready',
            android: {
              channelId: 'ClipCascade_Connection_Status',
              smallIcon: 'ic_small_icon',
              pressAction: { id: 'default', launchActivity: 'default' },
            },
          });
        };
        // Never throws: a failed notification or row must not fail the run.
        const reportShareNotSent = async item => {
          try {
            await showShareNotSentNotification();
          } catch (error) {
            warnServiceLifecycle('failed to show share-not-sent notification', error);
          }
          try {
            await appendActivityEvent({
              direction: 'outbound',
              type: SHARE_TYPES[item.event].type,
              status: 'Error',
              metadata: {
                statusDetail: 'Share not sent: ClipCascade was not ready',
              },
            });
          } catch (error) {
            warnServiceLifecycle('failed to record unsent share', error);
          }
        };
        reportUnsentShares = async () => {
          const unsent = heldShares;
          heldShares = [];
          for (const item of unsent) {
            await reportShareNotSent(item);
          }
        };
        const processHeldShares = () => {
          if (shareProcessing) {
            return shareProcessing;
          }
          if (heldShares.length === 0) {
            return Promise.resolve();
          }
          const processing = (async () => {
            await Promise.resolve(); // let the assignment below happen first
            try {
              while (heldShares.length > 0) {
                const item = heldShares[0];
                const age = Date.now() - Number(item.receivedAt);
                if (!(age <= PENDING_SHARE_MAX_AGE_MS)) {
                  heldShares.shift();
                  await reportShareNotSent(item);
                  continue;
                }
                if (!sharesReady || !isResendConnected()) {
                  return;
                }
                heldShares.shift();
                await handleSharedContent(SHARE_TYPES[item.event].type, item.value);
              }
            } finally {
              if (shareProcessing === processing) {
                shareProcessing = null;
              }
            }
          })();
          shareProcessing = processing;
          return processing;
        };
        // Serialised: each take removes what it returns, so a share is
        // delivered once.
        const takePendingShares = () => {
          shareTakeChain = shareTakeChain
            .then(async () => {
              const items =
                (await NativeBridgeModule.takePendingShares?.()) || [];
              for (const item of Array.isArray(items) ? items : []) {
                const shareType = SHARE_TYPES[item?.event];
                if (shareType && item.key === shareType.key && item.value) {
                  heldShares.push(item);
                }
              }
            })
            .catch(error => {
              warnServiceLifecycle('failed to take pending shares', error);
            })
            .then(() => processHeldShares());
          return shareTakeChain;
        };
        DeviceEventEmitter.addListener('SHARED_PENDING', () => {
          takePendingShares();
        });

        let clipboardOnChange = null;
        let shizukuStatusOnChange = null;
        let activeClipboardModule = null;
        let activeClipboardBackend = 'legacy';
        let pausedShizukuStatus = null;
        let shizukuBootGraceChecksRemaining =
          taskData?.launchReason === 'BOOT_COMPLETED'
            ? SHIZUKU_BOOT_GRACE_HEALTH_CHECKS
            : 0;

        const setClipboardCaptureStatus = async ({
          backend,
          shizukuStatus,
        }) => {
          await setDataInAsyncStorage('clipboard_capture_backend', backend);
          await setDataInAsyncStorage('shizuku_status', shizukuStatus);
        };

        const appendShizukuSystemEvent = async message => {
          await appendActivityEvent({
            direction: 'system',
            type: 'text',
            status: 'System',
            content: message,
          });
        };

        const showShizukuUnavailableNotification = async shizukuStatus => {
          await notifee.displayNotification({
            id: 'ClipCascade_Shizuku_Status_Notification_Id',
            title: 'ClipCascade: Shizuku clipboard backend unavailable',
            body: getClipboardCaptureUnavailableMessage(shizukuStatus),
            android: {
              channelId: 'ClipCascade_Connection_Status',
              smallIcon: 'ic_small_icon',
              color: 'gray',
              pressAction: {
                id: 'default',
                launchActivity: 'default',
              },
            },
          });
        };

        const clearShizukuRecoveryStatus = async () => {
          await notifee.cancelNotification(
            'ClipCascade_Shizuku_Status_Notification_Id',
          );
          const currentStatusMessage =
            await getDataFromAsyncStorage('wsStatusMessage');
          if (
            isClipboardCaptureStatusMessageClearableOnRecovery(
              currentStatusMessage,
            ) ||
            isClipboardCaptureUnavailableStatusMessage(currentStatusMessage)
          ) {
            await setDataInAsyncStorage('wsStatusMessage', '');
          }
        };

        const getNativeShizukuStatus = async () => {
          if (!ShizukuClipboard?.getStatus) {
            return 'not_installed';
          }

          try {
            const status = await ShizukuClipboard.getStatus();
            return typeof status === 'string'
              ? status
              : status?.status || 'disconnected';
          } catch (error) {
            return 'disconnected';
          }
        };

        const handleShizukuPaused = async shizukuStatus => {
          const provider = resolveClipboardCaptureProvider({
            enableShizukuClipboardBackend: 'true',
            shizukuStatus,
          });
          if (provider.shouldNotifyUnavailable) {
            warnServiceLifecycle('Shizuku backend unavailable', {
              shizukuStatus: provider.shizukuStatus,
            });
          } else {
            logServiceLifecycle('Shizuku backend pending', {
              shizukuStatus: provider.shizukuStatus,
            });
          }
          activeClipboardBackend = provider.backend;
          pausedShizukuStatus = provider.shizukuStatus;
          await setClipboardCaptureStatus(provider);

          const statusMessage = getClipboardCaptureStatusMessage(
            provider.shizukuStatus,
          );
          const activityMessage = provider.shouldNotifyUnavailable
            ? getClipboardCaptureUnavailableMessage(provider.shizukuStatus)
            : statusMessage;
          await setDataInAsyncStorage(
            'wsStatusMessage',
            statusMessage,
          );
          if (activityMessage) {
            await appendShizukuSystemEvent(activityMessage);
          }
          if (provider.shouldNotifyUnavailable) {
            await showShizukuUnavailableNotification(provider.shizukuStatus);
          }
        };

        const stopActiveClipboardCapture = async () => {
          try {
            clipboardOnChange?.remove?.();
            shizukuStatusOnChange?.remove?.();
          } catch (error) {
            // no-op
          }
          clipboardOnChange = null;
          shizukuStatusOnChange = null;

          const modulesToStop = [
            activeClipboardModule,
            ClipboardListener,
            ShizukuClipboard,
          ].filter(Boolean);
          const uniqueModulesToStop = [...new Set(modulesToStop)];

          for (const clipboardModule of uniqueModulesToStop) {
            try {
              await clipboardModule?.stopListening?.();
            } catch (error) {
              // no-op
            }
          }
          activeClipboardModule = null;
        };

        const appendShizukuUriUnavailableEvent = async (type_, clipContent) => {
          await appendActivityEvent({
            direction: 'outbound',
            type: type_,
            status: 'Ignored',
            content: clipContent,
            metadata: {
              statusDetail: 'Shizuku URI access unavailable',
            },
          });
          await setDataInAsyncStorage(
            'wsStatusMessage',
            SHIZUKU_URI_ACCESS_UNAVAILABLE_STATUS_MESSAGE,
          );
        };

        const handleAutomaticClipboardChange = async params => {
          try {
            if (params && params.content && params.type) {
              const backend = params.backend || activeClipboardBackend;
              if (
                await consumeLocalClipboardReplay({
                  getValue: getDataFromAsyncStorage,
                  setValue: setDataInAsyncStorage,
                  type: params.type,
                  content: params.content,
                })
              ) {
                return;
              }
              // Text echoes are dropped natively by the write-origin marker;
              // an image echo is identified by the app's own cache URI.
              if (
                params.type === 'image' &&
                isLocalClipboardImageUri(params.content)
              ) {
                return;
              }

              await appendActivityEvent({
                direction: 'outbound',
                type: params.type,
                status: 'Detected',
                content: params.content,
                metadata: await getOutboundClipboardMetadata(
                  params.content,
                  params.type,
                ),
              });
              await sendClipBoard(params.content, params.type, { backend });
            }
          } catch (e) {
            if (
              (params?.backend === 'shizuku' ||
                activeClipboardBackend === 'shizuku') &&
              params?.type !== 'text'
            ) {
              await appendShizukuUriUnavailableEvent(
                params?.type || 'files',
                params?.content,
              );
              return;
            }

            await setDataInAsyncStorage(
              'wsStatusMessage',
              '❌ Outbound Error: ' + e,
            );
            await appendActivityError('outbound', params?.type || 'text', e);
          }
        };

        const startAutomaticClipboardCapture = async () => {
          await stopActiveClipboardCapture();

          const nativeShizukuStatus =
            runtimeSettings.enable_shizuku_clipboard_backend === 'true'
              ? await getNativeShizukuStatus()
              : 'disabled';
          const shizukuStatus =
            runtimeSettings.enable_shizuku_clipboard_backend === 'true'
              ? resolveShizukuStartupStatus({
                  nativeStatus: nativeShizukuStatus,
                  bootGraceChecksRemaining: shizukuBootGraceChecksRemaining,
                })
              : nativeShizukuStatus;
          const provider = resolveClipboardCaptureProvider({
            enableShizukuClipboardBackend:
              runtimeSettings.enable_shizuku_clipboard_backend,
            shizukuStatus,
          });
          logServiceLifecycle('clipboard capture provider resolved', {
            backend: provider.backend,
            shizukuStatus: provider.shizukuStatus,
            automaticCaptureEnabled: provider.automaticCaptureEnabled,
          });

          activeClipboardBackend = provider.backend;
          await setClipboardCaptureStatus(provider);

          if (!provider.automaticCaptureEnabled) {
            await handleShizukuPaused(provider.shizukuStatus);
            return;
          }

          activeClipboardModule =
            provider.backend === 'shizuku'
              ? ShizukuClipboard
              : ClipboardListener;

          if (!activeClipboardModule?.startListening) {
            await handleShizukuPaused('not_installed');
            return;
          }

          const clipboardListener = new NativeEventEmitter(
            activeClipboardModule,
          );
          // Subscribe to Shizuku status before starting: the native poller can
          // report a failure before startListening resolves. Events during
          // startup are kept and applied once the start result is known.
          let shizukuStarting = provider.backend === 'shizuku';
          let shizukuStatusDuringStart = null;
          const onShizukuStatus = async nextStatus => {
            logServiceLifecycle('Shizuku status event', {
              nextStatus,
            });
            if (nextStatus === 'connected') {
              activeClipboardBackend = 'shizuku';
              pausedShizukuStatus = null;
              shizukuBootGraceChecksRemaining = 0;
              await setClipboardCaptureStatus({
                backend: 'shizuku',
                shizukuStatus: 'connected',
              });
              await clearShizukuRecoveryStatus();
              await appendShizukuSystemEvent('Shizuku connected');
            } else {
              await stopActiveClipboardCapture();
              await handleShizukuPaused(nextStatus);
            }
          };
          if (provider.backend === 'shizuku') {
            shizukuStatusOnChange = clipboardListener.addListener(
              'onShizukuStatusChange',
              async event => {
                const nextStatus = event?.status || 'disconnected';
                if (shizukuStarting) {
                  // Keep the first stop seen during startup: a later
                  // "connected" (binder back) does not restart the poller
                  // that stop ended.
                  if (
                    !shizukuStatusDuringStart ||
                    shizukuStatusDuringStart === 'connected'
                  ) {
                    shizukuStatusDuringStart = nextStatus;
                  }
                  return;
                }
                await onShizukuStatus(nextStatus);
              },
            );
          }
          const startResult = await activeClipboardModule.startListening();
          const nativeStartStatus =
            typeof startResult === 'string'
              ? startResult
              : startResult?.status || provider.shizukuStatus;
          const startStatus =
            provider.backend === 'shizuku'
              ? resolveShizukuStartupStatus({
                  nativeStatus: nativeStartStatus,
                  bootGraceChecksRemaining: shizukuBootGraceChecksRemaining,
                })
              : nativeStartStatus;
          logServiceLifecycle('clipboard capture native listener started', {
            backend: provider.backend,
            startStatus,
          });

          if (provider.backend === 'shizuku' && startStatus !== 'connected') {
            await stopActiveClipboardCapture();
            await handleShizukuPaused(startStatus);
            return;
          }

          pausedShizukuStatus = null;
          shizukuBootGraceChecksRemaining = 0;

          clipboardOnChange = clipboardListener.addListener(
            'onClipboardChange',
            handleAutomaticClipboardChange,
          );

          if (provider.backend === 'shizuku') {
            shizukuStarting = false;
            if (
              shizukuStatusDuringStart &&
              shizukuStatusDuringStart !== 'connected'
            ) {
              // The poller stopped before we were listening for it.
              await onShizukuStatus(shizukuStatusDuringStart);
              return;
            }
            await clearShizukuRecoveryStatus();
            await appendShizukuSystemEvent('Shizuku connected');
          }
        };

        const clearFiles = async (expensiveCall = false) => {
          files_in_memory = null;
          if (!expensiveCall) {
            await notifee.cancelNotification(
              'ClipCascade_Download_Files_Notification_Id',
            );
            await setDataInAsyncStorage('filesAvailableToDownload', 'false');
            await setDataInAsyncStorage('downloadFiles', 'false');
            await setDataInAsyncStorage('dirPath', '');
          }
        };

        const showFilesDownloadNotification = async msg => {
          // Display a silent notification
          await notifee.displayNotification({
            id: 'ClipCascade_Download_Files_Notification_Id',
            title: msg,
            android: {
              channelId: 'ClipCascade',
              smallIcon: 'ic_small_icon',
              color: 'gray',
              pressAction: {
                id: 'default',
                launchActivity: 'default',
              },
            },
          });
        };

        const showWebSocketStatusNotification = async (
          msg,
          timeout = 10000,
        ) => {
          await notifee.displayNotification({
            id: 'ClipCascade_WebSocket_Status_Notification_Id',
            title: msg,
            android: {
              channelId: 'ClipCascade_Connection_Status',
              smallIcon: 'ic_small_icon',
              pressAction: {
                id: 'default',
                launchActivity: 'default',
              },
              timeoutAfter: timeout === -1 ? undefined : timeout,
            },
          });
        };

        const outboundDeliveryKey = deliveryId => `outbound:delivery:${deliveryId}`;

        // Apply an inbound item: text and images go to the clipboard (the
        // native write carries the write-origin marker), files are offered
        // for download and recorded as Available, not Applied.
        const applyInboundClipboard = async (cb, type_, inboundMetadata, operationKey) => {
          if (!(await validateClipboardSize(cb, type_, 'Inbound'))) { return false; }
          if (type_ === 'text') {
            await NativeBridgeModule.copyTextToClipboard(cb);
          } else if (type_ === 'image') {
            await NativeBridgeModule.copyBase64ImageToClipboardUsingCache(cb);
          } else if (type_ === 'files') {
            await showFilesDownloadNotification('📥 Download File(s)');
            files_in_memory = cb;
            await setDataInAsyncStorage('filesAvailableToDownload', 'true');
            await appendActivityEvent({ direction: 'inbound', type: type_, status: 'Available',
              content: cb, metadata: { ...inboundMetadata, statusDetail: 'File download queued; not applied to clipboard' }, operationKey });
            return false;
          } else {
            return false;
          }
          await appendActivityEvent({
            direction: 'inbound',
            type: type_,
            status: 'Applied',
            content: cb,
            metadata: inboundMetadata,
            operationKey,
          });
          return true;
        };

        if (server_mode === 'P2S') {
          stompDisconnectedSince = Date.now();
          const markStompDisconnected = () => {
            if (stompDisconnectedSince == null) {
              stompDisconnectedSince = Date.now();
            }
            notifyClipboardResendState();
          };

          // websocket stomp client
          stompClient = new Client({
            brokerURL: websocket_url,
            connectHeaders: buildStompConnectHeaders(authSettings),
            ...createStompTransportConfig({
              reconnectDelay: RECONNECT_WS_TIMER,
              heartbeatIncoming: stompHeartbeatMs,
            }),
            forceBinaryWSFrames: true, // https://stomp-js.github.io/api-docs/latest/classes/Client.html#forceBinaryWSFrames
            // appendMissingNULLonIncoming: true, // https://stomp-js.github.io/api-docs/latest/classes/Client.html#appendMissingNULLonIncoming
            onConnect: async () => {
              logServiceLifecycle('STOMP connected');
              clipboardDelivery.resetOutbound();
              stompClient.subscribe('/user/queue/clipboard-delivery', async frame => {
                try {
                  const ack = JSON.parse(frame.body);
                  if (clipboardDelivery.acknowledge(ack)) {
                    // Mark the original Sent row; its replay payload stays.
                    updateClipboardEventStatus(outboundDeliveryKey(ack.deliveryId), {
                      status: 'Delivered',
                      metadata: { statusDetail: 'All targeted clients acknowledged clipboard application' },
                    });
                  }
                } catch { /* A malformed control frame must not interrupt clipboard sync. */ }
              });
              processHeldShares();
              stompDisconnectedSince = null;
              lastStompRecoveryAt = 0;
              intentionalStompReconnect = false;
              notifyClipboardResendState();
              await setDataInAsyncStorage('wsStatusMessage', '✅ Connected');

              // Subscribe to a topic
              stompClient.subscribe(SUBSCRIPTION_DESTINATION, async message => {
                try {
                  await setDataInAsyncStorage(
                    'wsStatusMessage',
                    '✅ Connected - Subscribed',
                  );

                  if (message && message.body) {
                    const body = JSON.parse(message.body);
                    let cb = String(body.payload);
                    const type_ = body.type ?? 'text';

                    //decrypt
                    if (cipher_enabled === 'true') {
                      try {
                        cb = await decrypt(JSON.parse(cb));
                      } catch (error) {
                        throw new Error(
                          `Encryption must be enabled on all devices if enabled. JSON parsing failed: ${error.message}`,
                        );
                      }
                    }

                    const inboundMetadata = await getInboundClipboardMetadata(
                      cb,
                      type_,
                    );
                    // hash clipboard content
                    const hcb = await hashCB(cb);
                    const operationKey = `inbound:${type_}:${hcb}`;
                    const tracked = hasClipboardDelivery(body.metadata);
                    if (!tracked && !(await newCB(hcb))) {
                      return;
                    }

                    // Visible side effects happen only for the first
                    // application; a retry of a completed delivery is only
                    // re-acknowledged and leaves newer file offers and the
                    // existing activity rows alone.
                    const applied = await clipboardDelivery.applyOnce(body.metadata, cb, type_, async () => {
                      await clearFiles();
                      await appendActivityEvent({
                        direction: 'inbound',
                        type: type_,
                        status: 'Received',
                        content: cb,
                        metadata: inboundMetadata,
                        operationKey,
                      });
                      return applyInboundClipboard(cb, type_, inboundMetadata, operationKey);
                    });
                    if (applied && tracked) {
                      stompClient.publish({ destination: '/app/clipboard-ack', body: JSON.stringify({
                        protocol: 1, ackType: 'clipboard_applied', deliveryId: body.metadata.deliveryId,
                        sourceSessionId: body.metadata.sourceSessionId,
                      }) });
                    }
                  }
                } catch (e) {
                  await setDataInAsyncStorage(
                    'wsStatusMessage',
                    '❌ Inbound Error: ' + e,
                  );
                  await appendActivityError('inbound', 'text', e);
                }
              });

              attachClientHealth(stompClient, getInstalledAppVersion());

              if (
                runtimeSettings.enable_websocket_status_notification === 'true'
              ) {
                if (websocket_status_notification_toggle == true) {
                  websocket_status_notification_toggle = false;
                  await showWebSocketStatusNotification(
                    'WebSocket Connection Restored 🔗',
                  );
                } else {
                  await notifee.cancelNotification(
                    'ClipCascade_WebSocket_Status_Notification_Id',
                  );
                }
              }
            },
            onDisconnect: async () => {
              logServiceLifecycle('STOMP disconnected');
              markStompDisconnected();
              await setDataInAsyncStorage('wsStatusMessage', 'Disconnected');
            },
            onStompError: async frame => {
              markStompDisconnected();
              warnServiceLifecycle('STOMP error', {
                command: frame?.command,
                headers: frame?.headers,
                body: frame?.body,
              });
              await setDataInAsyncStorage(
                'wsStatusMessage',
                '❌ STOMP Error: ' + JSON.stringify(frame, null, 2),
              );
            },
            onWebSocketError: async event => {
              markStompDisconnected();
              warnServiceLifecycle('WebSocket error', event);
              await setDataInAsyncStorage(
                'wsStatusMessage',
                '❌ WebSocket Error: ' + JSON.stringify(event, null, 2),
              );
            },
            onWebSocketClose: async event => {
              markStompDisconnected();
              warnServiceLifecycle('WebSocket closed', {
                code: event?.code,
                reason: event?.reason,
              });
              const reason = event?.reason || 'closed by client';
              await setDataInAsyncStorage(
                'wsStatusMessage',
                `⚠️ WebSocket Close: ${reason}`,
              );
              if (
                !intentionalStompReconnect &&
                shouldAnnounceConnectionLost({
                  idle: stompScreenIdle,
                  wokeAt: stompWokeAt,
                  now: Date.now(),
                }) &&
                runtimeSettings.enable_websocket_status_notification ===
                  'true' &&
                websocket_status_notification_toggle == false &&
                (await getDataFromAsyncStorage('wsIsRunning')) === 'true'
              ) {
                websocket_status_notification_toggle = true;
                await showWebSocketStatusNotification(
                  'WebSocket Connection Lost ⛓️‍💥',
                  -1,
                );
              }
            },
          });

          // start websocket stomp connection
          isResendConnected = () => Boolean(stompClient?.connected);
          stompClient.activate();

          // send clipboard content P2S
          sendClipBoardP2S = async (
            clipContent,
            type_ = 'text',
            options = {},
          ) => {
            const originalClipContent = clipContent;
            let outboundMetadata = {};
            try {
              await clearFiles();

              outboundMetadata = await getOutboundClipboardMetadata(
                originalClipContent,
                type_,
              );
              if (!(stompClient && stompClient.connected)) {
                await appendActivityEvent({
                  direction: 'outbound',
                  type: type_,
                  status: 'Error',
                  content: originalClipContent,
                  metadata: {
                    ...outboundMetadata,
                    statusDetail: 'WebSocket not connected',
                  },
                });
                return;
              }

              if (
                (type_ === 'image' &&
                  runtimeSettings.enable_image_sharing === 'false') ||
                (type_ === 'files' &&
                  runtimeSettings.enable_file_sharing === 'false')
              ) {
                await appendActivityEvent({
                  direction: 'outbound',
                  type: type_,
                  status: 'Ignored',
                  content: originalClipContent,
                  metadata: {
                    ...outboundMetadata,
                    statusDetail: 'Sharing disabled',
                  },
                });
                return;
              }

              if (await validateClipboardSize(clipContent, type_, 'Outbound')) {
                // base64 encode
                if (type_ === 'image') {
                  clipContent = await NativeBridgeModule.getFileAsBase64(
                    clipContent,
                  );
                } else if (type_ === 'files') {
                  clipContent = await encodeOutboundFiles(clipContent);
                }

                if (!clipboardDelivery.shouldSuppress(clipContent, type_) || options.manualResend) {
                  const message = await clipboardDelivery.prepare(clipContent, type_, async () => {
                    const deliveryId = await generateUuid();
                    const wirePayload = cipher_enabled === 'true' ? await encrypt(clipContent) : clipContent;
                    return { id: deliveryId, body: JSON.stringify({
                      payload: String(wirePayload), type: type_, metadata: { deliveryId },
                    }) };
                  }, Boolean(options.manualResend));

                  await setDataInAsyncStorage(
                    'wsStatusMessage',
                    '✅ Connected - Broadcasting',
                  );

                  // send
                  stompClient.publish({
                    destination: SEND_DESTINATION,
                    body: message.body,
                  });
                  await appendActivityEvent({
                    direction: 'outbound',
                    type: type_,
                    status: 'Sent',
                    content: originalClipContent,
                    metadata: options.manualResend
                      ? { ...outboundMetadata, statusDetail: 'Manual resend' }
                      : { ...outboundMetadata, statusDetail: 'Awaiting clipboard application ACK' },
                    operationKey: outboundDeliveryKey(message.id),
                  });
                  return true;
                } else {
                  await appendActivityEvent({
                    direction: 'outbound',
                    type: type_,
                    status: 'Ignored',
                    content: originalClipContent,
                    metadata: {
                      ...outboundMetadata,
                      statusDetail: 'Duplicate clipboard',
                    },
                  });
                }
              }
            } catch (e) {
              if (
                options.backend === 'shizuku' &&
                (type_ === 'image' || type_ === 'files')
              ) {
                await appendShizukuUriUnavailableEvent(
                  type_,
                  originalClipContent,
                );
                return;
              }
              await appendActivityError('outbound', type_, e);
              throw e;
            }
          };

          // stop events and connection P2S
          cleanupTransport = () =>
            stopServicesP2S({ stopForegroundService: false, updateStatus: false });
          stopServicesP2S = async (
            { stopForegroundService = true, updateStatus = true } = {},
          ) => {
            // 1) Stop clipboard listening
            await stopActiveClipboardCapture();

            // 2) Deactivate STOMP client safely
            if (stompClient) {
              // Remove stomp event handlers
              stompClient.onConnect = null;
              stompClient.onDisconnect = null;
              stompClient.onStompError = null;
              stompClient.onWebSocketError = null;
              stompClient.onWebSocketClose = () => {};

              // Retire locally even if the broker receipt or native close is lost.
              try {
                await stompClient.deactivate({ force: true });
              } catch (e) {
                warnServiceLifecycle('STOMP deactivate failed during stop', e);
                // no-op
              }
            }
            stompClient = null;

            if (updateStatus) {
              await setDataInAsyncStorage(
                'wsStatusMessage',
                '✅ Disconnected',
              );
            }
            cleanupClipboardListeners();
            if (stopForegroundService) {
              stopNativeSyncService();
            }
          };
        } else if (server_mode === 'P2P') {
          // p2p variables
          let myPeerId = null; // Your assigned peer ID from server
          let peers = new Set(); // Current set of known peer IDs in the "room"
          let peerConnections = createSafeKeyStore(); // Map: peerId -> RTCPeerConnection
          let dataChannels = createSafeKeyStore(); // Map: peerId -> RTCDataChannel
          isResendConnected = () => Object.values(dataChannels).some(c => c?.readyState === 'open');
          let liveConnectionsCount = 0; // Track open DataChannels
          let pendingPeerList = null;
          let p2pShuttingDown = false;
          const peerOpChains = createSafeKeyStore();
          const dataChannelHeartbeatTimers = createSafeKeyStore();
          const P2P_DC_KEEPALIVE_JSON = JSON.stringify({ _cc_keepalive: true });

          // Fragment variables
          let sendingFragmentId = '';
          // Inbound fragments: validated metadata, bounded buffered bytes and
          // expiry of incomplete transfers.
          const receivingFragments = createFragmentAssembler({
            getMaxBytes: () => {
              const limit = runtimeSettings.max_clipboard_size_local_limit_bytes;
              // Wire text is larger than the raw clipboard (base64, encryption).
              return limit >= 0
                ? Math.min(P2P_RECEIVE_HARD_CAP_BYTES, limit * 2 + 65536)
                : P2P_RECEIVE_HARD_CAP_BYTES;
            },
            fragmentSize: FRAGMENT_SIZE,
            ttlMs: P2P_INCOMPLETE_TRANSFER_TTL_MS,
          });
          let sendingFragmentStats = null;
          let receivingFragmentStats = null;

          getP2PStatusMessage = async () => {
            let msg = '📊';
            msg += ` Peers: ${liveConnectionsCount}`;
            if (sendingFragmentStats != null) {
              msg += ` | Sending: ${sendingFragmentStats}`;
            }
            if (receivingFragmentStats != null) {
              msg += ` | Receiving: ${receivingFragmentStats}`;
            }
            if (p2pMsg != null) {
              msg += ` | ${p2pMsg}`;
            }
            return msg;
          };

          const resetSendingFragmentId = async () => {
            sendingFragmentId = '';
            sendingFragmentStats = null;
            await resetP2PMsg();
          };

          const resetReceivingFragments = async () => {
            receivingFragments.reset();
            receivingFragmentStats = null;
            await resetP2PMsg();
          };

          const resetP2PMsg = async () => {
            p2pMsg = null;
            await p2pStatusMessageChanged();
          };

          const syncLiveConnectionsCount = async () => {
            liveConnectionsCount = Object.values(dataChannels).filter(
              c => c && c.readyState === 'open',
            ).length;
            notifyClipboardResendState();
            isP2PStatusMsgChanged = true;
            await p2pStatusMessageChanged();
            if (liveConnectionsCount > 0) {
              processHeldShares();
            }
          };

          const runSerializedPeerOp = (peerId, op) => {
            const prev =
              getSafeKeyStoreValue(peerOpChains, peerId) || Promise.resolve();
            const next = prev.then(() => op()).catch(() => {});
            setSafeKeyStoreValue(peerOpChains, peerId, next);
            return next;
          };

          const startDataChannelHeartbeat = (remotePeerId, channel) => {
            const existingTimer = getSafeKeyStoreValue(
              dataChannelHeartbeatTimers,
              remotePeerId,
            );
            if (existingTimer) {
              clearInterval(existingTimer);
            }
            setSafeKeyStoreValue(
              dataChannelHeartbeatTimers,
              remotePeerId,
              setInterval(() => {
                try {
                  if (channel.readyState === 'open') {
                    channel.send(P2P_DC_KEEPALIVE_JSON);
                  }
                } catch (e) {
                  // no-op
                }
              }, HEARTBEAT_INTERVAL),
            );
          };

          async function cleanupPeerConnections() {
            p2pShuttingDown = true;
            try {
              for (const id of Object.keys(dataChannelHeartbeatTimers)) {
                clearInterval(
                  getSafeKeyStoreValue(dataChannelHeartbeatTimers, id),
                );
                deleteSafeKeyStoreValue(dataChannelHeartbeatTimers, id);
              }
              for (const [, dc] of Object.entries(dataChannels)) {
                if (dc) {
                  try {
                    dc.onopen = null;
                    dc.onmessage = null;
                    dc.onclose = null;
                    dc.onerror = null;
                    dc.close();
                  } catch (e) {
                    // no-op
                  }
                }
              }
              dataChannels = createSafeKeyStore();

              for (const [, pc] of Object.entries(peerConnections)) {
                if (pc) {
                  try {
                    pc.onicecandidate = null;
                    pc.ondatachannel = null;
                    pc.onconnectionstatechange = null;
                    pc.close();
                  } catch (e) {
                    // no-op
                  }
                }
              }
              peerConnections = createSafeKeyStore();

              myPeerId = null;
              pendingPeerList = null;
              peers.clear();
              liveConnectionsCount = 0;
              for (const k of Object.keys(peerOpChains)) {
                deleteSafeKeyStoreValue(peerOpChains, k);
              }
              await resetReceivingFragments();
              await resetSendingFragmentId();
            } finally {
              p2pShuttingDown = false;
            }
          }

          // Callbacks act only for the socket they were attached to and only
          // while this run is the live one; Stop and run replacement cancel a
          // scheduled reconnect.
          let signalingStopped = false;
          let signalingRetryTimer = null;
          const signalingActive = socket =>
            !signalingStopped &&
            !serviceRun.isCancellationRequested() &&
            wsSignalingClient === socket;
          const cancelSignalingRetry = () => {
            if (signalingRetryTimer != null) {
              clearTimeout(signalingRetryTimer);
              signalingRetryTimer = null;
            }
          };
          const initializeWebSocketSignalingClient = async () => {
            if (
              wsSignalingClient == null &&
              !signalingStopped &&
              !serviceRun.isCancellationRequested()
            ) {
              const websocketOptions = buildWebSocketOptions(authSettings);
              const socket = websocketOptions
                ? new WebSocket(websocket_url, [], websocketOptions)
                : new WebSocket(websocket_url);
              wsSignalingClient = socket;

              socket.onopen = async () => {
                if (!signalingActive(socket)) {
                  return;
                }
                await cleanupPeerConnections();

                await setDataInAsyncStorage('wsStatusMessage', '✅ Connected');

                if (
                  runtimeSettings.enable_websocket_status_notification ===
                  'true'
                ) {
                  if (websocket_status_notification_toggle == true) {
                    websocket_status_notification_toggle = false;
                    await showWebSocketStatusNotification(
                      'WebSocket Connection Restored 🔗',
                    );
                  } else {
                    await notifee.cancelNotification(
                      'ClipCascade_WebSocket_Status_Notification_Id',
                    );
                  }
                }
              };

              socket.onmessage = async event => {
                if (!signalingActive(socket)) {
                  return;
                }
                try {
                  const data = JSON.parse(event.data);
                  switch (data.type) {
                    case 'ASSIGNED_ID':
                      if (myPeerId && myPeerId !== data.peerId) {
                        await cleanupPeerConnections();
                      }
                      myPeerId = data.peerId;
                      if (pendingPeerList != null) {
                        const pending = pendingPeerList;
                        pendingPeerList = null;
                        await handlePeerList(pending);
                      }
                      break;

                    case 'PEER_LIST':
                      await handlePeerList(data.peers);
                      break;

                    case 'OFFER':
                      await handleOffer(data.fromPeerId, data.offer);
                      break;

                    case 'ANSWER':
                      await handleAnswer(data.fromPeerId, data.answer);
                      break;

                    case 'ICE_CANDIDATE':
                      await handleIceCandidate(data.fromPeerId, data.candidate);
                      break;
                  }

                  await setDataInAsyncStorage(
                    'wsStatusMessage',
                    '✅ Connected',
                  );
                } catch (e) {
                  await setDataInAsyncStorage(
                    'wsStatusMessage',
                    '❌ Inbound Error: ' + e,
                  );
                }
              };

              socket.onerror = async event => {
                if (!signalingActive(socket)) {
                  return;
                }
                await setDataInAsyncStorage(
                  'wsStatusMessage',
                  '❌ WebSocket Error: ' + JSON.stringify(event, null, 2),
                );
              };

              socket.onclose = async event => {
                if (!signalingActive(socket)) {
                  return;
                }
                wsSignalingClient = null;
                const reason = event?.reason || 'closed by client';
                await setDataInAsyncStorage(
                  'wsStatusMessage',
                  '⚠️ WebSocket Close: ' + reason,
                );
                if (
                  runtimeSettings.enable_websocket_status_notification ===
                    'true' &&
                  websocket_status_notification_toggle == false &&
                  (await getDataFromAsyncStorage('wsIsRunning')) === 'true'
                ) {
                  websocket_status_notification_toggle = true;
                  await showWebSocketStatusNotification(
                    'WebSocket Connection Lost ⛓️‍💥',
                    -1,
                  );
                }

                if (signalingStopped || serviceRun.isCancellationRequested()) {
                  return;
                }
                cancelSignalingRetry();
                signalingRetryTimer = setTimeout(async () => {
                  signalingRetryTimer = null;
                  const wanted =
                    (await getDataFromAsyncStorage('wsIsRunning')) === 'true';
                  // Recheck after the wait: Stop or a newer run may have
                  // happened meanwhile.
                  if (wanted && wsSignalingClient == null) {
                    initializeWebSocketSignalingClient();
                  }
                }, RECONNECT_WS_TIMER);
              };
            }
          };

          // start websocket signaling connection
          initializeWebSocketSignalingClient();

          // send clipboard content P2P
          sendClipBoardP2P = async (
            clipContent,
            type_ = 'text',
            options = {},
          ) => {
            const originalClipContent = clipContent;
            let outboundMetadata = {};
            try {
              if (options.manualResend && !isResendConnected()) { return false; }
              await clearFiles();

              outboundMetadata = await getOutboundClipboardMetadata(
                originalClipContent,
                type_,
              );
              if (
                (type_ === 'image' &&
                  runtimeSettings.enable_image_sharing === 'false') ||
                (type_ === 'files' &&
                  runtimeSettings.enable_file_sharing === 'false')
              ) {
                await appendActivityEvent({
                  direction: 'outbound',
                  type: type_,
                  status: 'Ignored',
                  content: originalClipContent,
                  metadata: {
                    ...outboundMetadata,
                    statusDetail: 'Sharing disabled',
                  },
                });
                return;
              }

              if (await validateClipboardSize(clipContent, type_, 'Outbound')) {
                // base64 encode
                if (type_ === 'image') {
                  clipContent = await NativeBridgeModule.getFileAsBase64(
                    clipContent,
                  );
                } else if (type_ === 'files') {
                  clipContent = await encodeOutboundFiles(clipContent);
                }

                // P2P has no application ACKs: its delivery state stays unconfirmed.
                if (!clipboardDelivery.shouldSuppress(clipContent, type_) || options.manualResend) {
                  await resetSendingFragmentId();
                  await resetReceivingFragments();

                  const rawPayloadSizeInBytes =
                    textEncoder.encode(clipContent).length;

                  if (cipher_enabled === 'true') {
                    //ecrypt
                    clipContent = await encrypt(clipContent);
                  }

                  // fragment payload at code-point boundaries
                  const fragments = splitUtf8Fragments(clipContent, FRAGMENT_SIZE);

                  const metadata = {
                    id: await generateUuid(),
                    isFragmented: fragments.length > 1,
                    index: 0,
                    totalFragments: fragments.length,
                    combinedRawPayloadSizeInBytes: rawPayloadSizeInBytes,
                  };

                  // A recipient counts only if it accepted every fragment.
                  const recipients = new Set(
                    Object.values(dataChannels).filter(c => c?.readyState === 'open'),
                  );
                  if (options.manualResend && recipients.size === 0) {
                    throw new Error('No connected peers');
                  }
                  sendingFragmentId = metadata.id;
                  for (let i = 0; i < fragments.length && recipients.size > 0; i++) {
                    if (sendingFragmentId != metadata.id) {
                      return;
                    }

                    const messageJson = JSON.stringify({
                      payload: fragments[i],
                      type: type_,
                      metadata: metadata,
                    });
                    metadata.index += 1;

                    for (const channel of recipients) {
                      try {
                        if (channel.readyState !== 'open') {
                          throw new Error('DataChannel closed');
                        }
                        channel.send(messageJson);
                      } catch (error) {
                        recipients.delete(channel);
                      }
                    }

                    // Update stats
                    if (metadata.isFragmented) {
                      sendingFragmentStats = `${metadata.index}/${metadata.totalFragments}`;
                      await p2pStatusMessageChanged();
                    }
                  }
                  await resetSendingFragmentId();
                  if (recipients.size === 0) {
                    if (options.manualResend) {
                      throw new Error('No recipient available');
                    }
                    await appendActivityEvent({
                      direction: 'outbound',
                      type: type_,
                      status: 'Error',
                      content: originalClipContent,
                      metadata: {
                        ...outboundMetadata,
                        statusDetail: 'No recipient available',
                      },
                    });
                    return false;
                  }
                  await appendActivityEvent({
                    direction: 'outbound',
                    type: type_,
                    status: 'Sent',
                    content: originalClipContent,
                    metadata: {
                      ...outboundMetadata,
                      statusDetail:
                        fragments.length +
                        ' fragment(s), ' +
                        recipients.size +
                        ' peer(s)',
                    },
                  });
                  return true;
                } else {
                  await appendActivityEvent({
                    direction: 'outbound',
                    type: type_,
                    status: 'Ignored',
                    content: originalClipContent,
                    metadata: {
                      ...outboundMetadata,
                      statusDetail: 'Duplicate clipboard',
                    },
                  });
                }
              }
            } catch (e) {
              if (
                options.backend === 'shizuku' &&
                (type_ === 'image' || type_ === 'files')
              ) {
                await appendShizukuUriUnavailableEvent(
                  type_,
                  originalClipContent,
                );
                return;
              }
              p2pMsg = '❌ P2P Outbound Error: ' + JSON.stringify(e, null, 2);
              await p2pStatusMessageChanged();
              await appendActivityError('outbound', type_, e);
            }
          };

          // stop events and connection P2P
          cleanupTransport = () =>
            stopServicesP2P({ stopForegroundService: false, updateStatus: false });
          stopServicesP2P = async (
            { stopForegroundService = true, updateStatus = true } = {},
          ) => {
            // 1) Stop listening to clipboard events
            signalingStopped = true;
            cancelSignalingRetry();
            await stopActiveClipboardCapture();

            // 2) Clean up the WebSocket (signaling client)
            if (wsSignalingClient) {
              // Remove all listeners so it won't re-fire or reconnect
              wsSignalingClient.onopen = null;
              wsSignalingClient.onmessage = null;
              wsSignalingClient.onerror = null;
              wsSignalingClient.onclose = null;

              // Close it
              try {
                wsSignalingClient.close();
              } catch (e) {
                // no-op
              }
            }
            wsSignalingClient = null;

            // 3) Close all DataChannels and RTCPeerConnections
            await cleanupPeerConnections();

            // 4) Finally, stop the foreground service
            if (updateStatus) {
              await setDataInAsyncStorage(
                'wsStatusMessage',
                '✅ Disconnected',
              );
              await setDataInAsyncStorage('p2pStatusMessage', '');
            }
            cleanupClipboardListeners();
            if (stopForegroundService) {
              stopNativeSyncService();
            }
          };

          // send message to websocket signaling server
          const signalingSend = async obj => {
            try {
              if (
                wsSignalingClient &&
                wsSignalingClient.readyState === WebSocket.OPEN
              ) {
                wsSignalingClient.send(JSON.stringify(obj));
                await setDataInAsyncStorage('wsStatusMessage', '✅ Connected');
              }
            } catch (e) {
              await setDataInAsyncStorage(
                'wsStatusMessage',
                '❌ Outbound Error: ' + e,
              );
            }
          };

          const reportIncompleteTransfer = async (statusDetail, type_ = 'text') => {
            p2pMsg = 'Failed to receive: ' + statusDetail;
            await p2pStatusMessageChanged();
            await appendActivityEvent({
              direction: 'inbound',
              type: type_,
              status: 'Error',
              metadata: { statusDetail },
            });
          };
          expireP2PFragments = async () => {
            if (receivingFragments.expire()) {
              receivingFragmentStats = null;
              await reportIncompleteTransfer('Incomplete clipboard transfer expired');
            }
          };

          // receive clipboard content P2P
          const onDataChannelMessage = async messageJson => {
            try {
              const message = JSON.parse(messageJson);
              if (message && message._cc_keepalive === true) {
                return;
              }

              await clearFiles(true);
              await resetSendingFragmentId();

              let cb = String(message.payload);
              const type_ = message.type ?? 'text';
              const metadata = message.metadata;

              // Check if the payload exceeds the maximum size: first layer protection
              if (
                metadata != null &&
                runtimeSettings.max_clipboard_size_local_limit_bytes >= 0 &&
                metadata.combinedRawPayloadSizeInBytes >
                  runtimeSettings.max_clipboard_size_local_limit_bytes
              ) {
                await resetReceivingFragments();
                p2pMsg = `⚠️ Payload size limit exceeded: ${metadata['combinedRawPayloadSizeInBytes']} bytes exceeds ${runtimeSettings.max_clipboard_size_local_limit_bytes} bytes`;
                await p2pStatusMessageChanged();
                await appendActivityEvent({
                  direction: 'inbound',
                  type: type_,
                  status: 'Ignored',
                  metadata: {
                    sizeBytes: metadata.combinedRawPayloadSizeInBytes,
                    statusDetail:
                      'Size ' +
                      metadata.combinedRawPayloadSizeInBytes +
                      ' bytes exceeds configured limit',
                  },
                });
                return;
              }

              // Fragmented message handling
              if (metadata != null && metadata.isFragmented) {
                const result = receivingFragments.add(metadata, cb);
                if (result.expired) {
                  await reportIncompleteTransfer('Incomplete clipboard transfer expired');
                }
                if (result.status === 'pending') {
                  receivingFragmentStats = `${result.received}/${result.total}`;
                  await p2pStatusMessageChanged();
                  return;
                }
                if (result.status !== 'complete') {
                  await resetReceivingFragments();
                  await reportIncompleteTransfer(
                    result.status === 'overflow'
                      ? 'Clipboard transfer exceeds the receive limit'
                      : 'Invalid clipboard fragment',
                    type_,
                  );
                  return;
                }
                cb = result.payload;
              } else if (
                Buffer.byteLength(cb, 'utf8') > receivingFragments.maxBytes()
              ) {
                await reportIncompleteTransfer(
                  'Clipboard transfer exceeds the receive limit',
                  type_,
                );
                return;
              }

              await clearFiles();

              // decrypt
              if (cipher_enabled === 'true') {
                try {
                  cb = await decrypt(JSON.parse(cb));
                } catch (error) {
                  throw new Error(
                    `Encryption must be enabled on all devices if enabled. JSON parsing failed: ${error.message}`,
                  );
                }
              }

              const inboundMetadata = await getInboundClipboardMetadata(
                cb,
                type_,
              );
              // hash clipboard content
              const hcb = await hashCB(cb);
              const operationKey = `inbound:${type_}:${hcb}`;
              if (!(await newCB(hcb))) {
                await resetReceivingFragments();
                return;
              }

              await appendActivityEvent({
                direction: 'inbound',
                type: type_,
                status: 'Received',
                content: cb,
                metadata: inboundMetadata,
                operationKey,
              });

              await resetReceivingFragments();
              await applyInboundClipboard(cb, type_, inboundMetadata, operationKey);
            } catch (e) {
              p2pMsg = '❌ P2P Inbound Error: ' + e;
              await p2pStatusMessageChanged();
              await appendActivityError('inbound', 'text', e);
            }
          };

          /**
           * The server gave us the entire list of peers in the "room".
           * For each peer, create a PeerConnection if we don't have one yet.
           */
          const handlePeerList = async peerList => {
            if (!myPeerId) {
              pendingPeerList = Array.isArray(peerList) ? [...peerList] : [];
              return;
            }
            const updatedPeers = new Set(peerList);
            peers = updatedPeers;
            await removeStalePeers(updatedPeers);

            peers.forEach(async pid => {
              if (pid === myPeerId) return; // skip self
              if (!getSafeKeyStoreValue(peerConnections, pid)) {
                // Create new PeerConnection
                const pc = await createPeerConnection(pid);
                setSafeKeyStoreValue(peerConnections, pid, pc);

                // Tie-breaker: only the "lower" ID makes the offer to avoid collisions
                if (myPeerId < pid) {
                  const channel = await pc.createDataChannel('cliptext');
                  setSafeKeyStoreValue(dataChannels, pid, channel);
                  await setupDataChannel(pid, channel);
                  await createOffer(pid);
                }
              }
            });
          };

          /**
           * Close connections and data channels for peers that no longer exist in PEER_LIST.
           */
          const removeStalePeers = async updatedPeers => {
            // 1) Find which peer IDs are no longer present
            const stalePeerIds = Object.keys(peerConnections).filter(
              pid => !updatedPeers.has(pid),
            );
            // 2) For each stale peer, close data channel and peer connection
            for (const oldPid of stalePeerIds) {
              deleteSafeKeyStoreValue(peerOpChains, oldPid);
              const timer = getSafeKeyStoreValue(
                dataChannelHeartbeatTimers,
                oldPid,
              );
              if (timer) {
                clearInterval(timer);
                deleteSafeKeyStoreValue(dataChannelHeartbeatTimers, oldPid);
              }
              const dc = getSafeKeyStoreValue(dataChannels, oldPid);
              if (dc) {
                try {
                  dc.onopen = null;
                  dc.onmessage = null;
                  dc.onclose = null;
                  dc.onerror = null;
                  dc.close();
                } catch (err) {}
                deleteSafeKeyStoreValue(dataChannels, oldPid);
              }

              const pc = getSafeKeyStoreValue(peerConnections, oldPid);
              if (pc) {
                try {
                  pc.onicecandidate = null;
                  pc.ondatachannel = null;
                  pc.onconnectionstatechange = null;
                  pc.close();
                } catch (err) {}
                deleteSafeKeyStoreValue(peerConnections, oldPid);
              }
            }
            await syncLiveConnectionsCount();
          };

          const disposePeerConnection = async peerId => {
            const timer = getSafeKeyStoreValue(
              dataChannelHeartbeatTimers,
              peerId,
            );
            if (timer) {
              clearInterval(timer);
              deleteSafeKeyStoreValue(dataChannelHeartbeatTimers, peerId);
            }
            const dc = getSafeKeyStoreValue(dataChannels, peerId);
            if (dc) {
              try {
                dc.onopen = null;
                dc.onmessage = null;
                dc.onclose = null;
                dc.onerror = null;
                dc.close();
              } catch (e) {
                // no-op
              }
              deleteSafeKeyStoreValue(dataChannels, peerId);
            }
            const pc = getSafeKeyStoreValue(peerConnections, peerId);
            if (pc) {
              try {
                pc.onicecandidate = null;
                pc.ondatachannel = null;
                pc.onconnectionstatechange = null;
                pc.close();
              } catch (e) {
                // no-op
              }
              deleteSafeKeyStoreValue(peerConnections, peerId);
            }
            await syncLiveConnectionsCount();
          };

          /**
           * Create and return a RTCPeerConnection, set up listeners for ICE + DataChannel.
           */
          const createPeerConnection = async remotePeerId => {
            const pc = new RTCPeerConnection({
              iceServers: [
                {
                  urls: stun_url,
                },
              ],
            });

            pc.onicecandidate = async event => {
              if (event.candidate) {
                await signalingSend({
                  type: 'ICE_CANDIDATE',
                  fromPeerId: myPeerId,
                  toPeerId: remotePeerId,
                  candidate: event.candidate,
                });
              }
            };

            pc.ondatachannel = async event => {
              const channel = event.channel;
              setSafeKeyStoreValue(dataChannels, remotePeerId, channel);
              await setupDataChannel(remotePeerId, channel);
            };

            pc.onconnectionstatechange = () => {
              const st = pc.connectionState;
              if (st === 'failed' || st === 'closed') {
                recoverPeerTransport(remotePeerId, pc);
              }
            };

            return pc;
          };

          /**
           * Create an SDP offer for remotePeerId and send via signaling.
           */
          const createOffer = async remotePeerId => {
            const pc = getSafeKeyStoreValue(peerConnections, remotePeerId);
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);

            await signalingSend({
              type: 'OFFER',
              fromPeerId: myPeerId,
              toPeerId: remotePeerId,
              offer: pc.localDescription,
            });
          };

          const recoverPeerTransport = async (remotePeerId, deadPc) => {
            if (p2pShuttingDown || !myPeerId || !peers.has(remotePeerId)) {
              return;
            }
            if (
              deadPc != null &&
              getSafeKeyStoreValue(peerConnections, remotePeerId) !== deadPc
            ) {
              return;
            }
            await runSerializedPeerOp(remotePeerId, async () => {
              if (p2pShuttingDown || !myPeerId || !peers.has(remotePeerId)) {
                return;
              }
              if (
                deadPc != null &&
                getSafeKeyStoreValue(peerConnections, remotePeerId) !== deadPc
              ) {
                return;
              }
              if (deadPc == null) {
                const ch = getSafeKeyStoreValue(dataChannels, remotePeerId);
                if (ch && ch.readyState === 'open') {
                  return;
                }
              }
              await disposePeerConnection(remotePeerId);
              if (p2pShuttingDown || !myPeerId || !peers.has(remotePeerId)) {
                return;
              }
              const newPc = await createPeerConnection(remotePeerId);
              setSafeKeyStoreValue(peerConnections, remotePeerId, newPc);
              if (myPeerId < remotePeerId) {
                const channel = await newPc.createDataChannel('cliptext');
                setSafeKeyStoreValue(dataChannels, remotePeerId, channel);
                await setupDataChannel(remotePeerId, channel);
                await createOffer(remotePeerId);
              }
            });
          };

          /**
           * Handle incoming OFFER from remote, then respond with ANSWER.
           */
          const handleOffer = async (fromPeerId, offer) => {
            if (p2pShuttingDown) {
              return;
            }
            // Ignore delayed/stale OFFERs for peers removed from the latest PEER_LIST.
            // Startup guard: allow early signaling before ASSIGNED_ID/PEER_LIST is ready.
            if (myPeerId && peers.size > 0 && !peers.has(fromPeerId)) {
              return;
            }
            await runSerializedPeerOp(fromPeerId, async () => {
              if (p2pShuttingDown) {
                return;
              }
              // TOCTOU guard: PEER_LIST can change after the outer fast-path check.
              if (myPeerId && peers.size > 0 && !peers.has(fromPeerId)) {
                return;
              }
              // Full new offer (e.g. after peer recovery): must not apply on an
              // existing connected PC or datachannel counts diverge across devices.
              if (getSafeKeyStoreValue(peerConnections, fromPeerId)) {
                await disposePeerConnection(fromPeerId);
              }
              const pc = await createPeerConnection(fromPeerId);
              setSafeKeyStoreValue(peerConnections, fromPeerId, pc);

              await pc.setRemoteDescription(new RTCSessionDescription(offer));
              const answer = await pc.createAnswer();
              await pc.setLocalDescription(answer);

              await signalingSend({
                type: 'ANSWER',
                fromPeerId: myPeerId,
                toPeerId: fromPeerId,
                answer: pc.localDescription,
              });
            });
          };

          /**
           * Handle incoming ANSWER from remote to our previously sent OFFER.
           */
          const handleAnswer = async (fromPeerId, answer) => {
            const pc = getSafeKeyStoreValue(peerConnections, fromPeerId);
            if (!pc) {
              return;
            }
            if (
              pc.connectionState === 'failed' ||
              pc.connectionState === 'closed'
            ) {
              return;
            }

            await pc.setRemoteDescription(new RTCSessionDescription(answer));
          };

          /**
           * Handle incoming ICE candidate from remote peer.
           */
          const handleIceCandidate = async (fromPeerId, candidateData) => {
            const pc = getSafeKeyStoreValue(peerConnections, fromPeerId);
            if (!pc) {
              return;
            }
            if (
              pc.connectionState === 'failed' ||
              pc.connectionState === 'closed'
            ) {
              return;
            }

            await pc.addIceCandidate(new RTCIceCandidate(candidateData));
          };

          /**
           * Set up DataChannel for remotePeerId.
           */
          const setupDataChannel = async (remotePeerId, channel) => {
            channel.onopen = async () => {
              startDataChannelHeartbeat(remotePeerId, channel);
              await syncLiveConnectionsCount();
            };

            channel.onmessage = async e => {
              await onDataChannelMessage(e.data);
            };

            channel.onclose = async () => {
              const timer = getSafeKeyStoreValue(
                dataChannelHeartbeatTimers,
                remotePeerId,
              );
              if (timer) {
                clearInterval(timer);
                deleteSafeKeyStoreValue(
                  dataChannelHeartbeatTimers,
                  remotePeerId,
                );
              }
              await syncLiveConnectionsCount();
              await recoverPeerTransport(remotePeerId, null);
            };

            channel.onerror = async err => {
              p2pMsg = '❌ DataChannel error with ' + remotePeerId + ': ' + err;
              await p2pStatusMessageChanged();
            };

            if (channel.readyState === 'open') {
              startDataChannelHeartbeat(remotePeerId, channel);
              await syncLiveConnectionsCount();
            }
          };
        }

        // send clipboard content
        const sendClipBoard = async (
          clipContent,
          type_ = 'text',
          options = {},
        ) => {
          if (server_mode === 'P2S') {
            return await sendClipBoardP2S(clipContent, type_, options);
          } else if (server_mode === 'P2P') {
            return await sendClipBoardP2P(clipContent, type_, options);
          }
        };

        releaseResender = registerClipboardResender({
          send: sendClipBoard,
          isConnected: () => !serviceRun.isCancellationRequested() && isResendConnected(),
        });
        await startAutomaticClipboardCapture();
        // Listeners are attached and sendClipBoard exists: take the shares
        // queued natively before this run was ready.
        sharesReady = true;
        takePendingShares();

        // terminate service when wsIsRunning is false
        const stopServices = async options => {
          releaseResender?.();
          if (server_mode === 'P2S') {
            await stopServicesP2S(options);
          } else if (server_mode === 'P2P') {
            await stopServicesP2P(options);
          }

          cleanupClipboardListeners();
        };

        function waitForServiceTick() {
          return serviceRun.waitForTick(() =>
            NativeBridgeModule.waitForServiceTick(),
          );
        }

        async function pollFlagsLoop() {
          const POLL_KEYS = [
            'wsIsRunning',
            'echo',
            'downloadFiles',
            'filesAvailableToDownload',
            'enable_image_sharing',
            'enable_file_sharing',
            'enable_shizuku_clipboard_backend',
            'enable_websocket_status_notification',
            'max_clipboard_size_local_limit_bytes',
          ];

          while (true) {
            if (serviceRun.isCancellationRequested()) {
              logServiceLifecycle(
                'foreground run superseded; cleaning up transport',
              );
              await stopServices({
                stopForegroundService: false,
                updateStatus: false,
              });
              return;
            }

            let latest;
            try {
              healthPhase('reading_flags');
              const json = NativeBridgeModule.getFlagsSync(POLL_KEYS);
              latest = JSON.parse(json);
            } catch (error) {
              warnServiceLifecycle('Service health polling delayed', error);
              await setDataInAsyncStorage(
                'wsStatusMessage',
                '⚠️ Service health polling delayed: ' + error,
              );
              await waitForServiceTick();
              continue;
            }

            const previousShizukuBackendSetting =
              runtimeSettings.enable_shizuku_clipboard_backend;
            runtimeSettings = normalizeRuntimeSettings(
              runtimeSettings,
              latest,
              maxsize,
            );
            if (
              runtimeSettings.enable_shizuku_clipboard_backend !==
              previousShizukuBackendSetting
            ) {
              await startAutomaticClipboardCapture();
            }
            if (
              runtimeSettings.enable_shizuku_clipboard_backend === 'true' &&
              activeClipboardBackend === 'paused'
            ) {
              healthPhase('checking_shizuku');
              const reportedShizukuStatus = await getNativeShizukuStatus();
              const nativeShizukuStatus = resolveShizukuStartupStatus({
                nativeStatus: reportedShizukuStatus,
                bootGraceChecksRemaining: 0,
              });
              if (
                shouldRetryPausedShizukuCapture({
                  pauseStatus: pausedShizukuStatus,
                  nativeStatus: nativeShizukuStatus,
                })
              ) {
                shizukuBootGraceChecksRemaining = 0;
                await startAutomaticClipboardCapture();
              } else if (
                pausedShizukuStatus === SHIZUKU_STATUS.STARTUP_PENDING
              ) {
                if (
                  nativeShizukuStatus !== SHIZUKU_STATUS.DISCONNECTED ||
                  shizukuBootGraceChecksRemaining <= 0
                ) {
                  shizukuBootGraceChecksRemaining = 0;
                  await handleShizukuPaused(nativeShizukuStatus);
                } else {
                  shizukuBootGraceChecksRemaining -= 1;
                }
              }
            }

            // check if wsIsRunning is true or else terminate the service
            if (latest.wsIsRunning !== 'true') {
              logServiceLifecycle(
                'wsIsRunning disabled; stopping foreground loop',
              );
              await stopServices();
              await setDataInAsyncStorage(
                'wsForegroundServiceTerminated',
                'true',
              );
              break;
            }

            if (server_mode === 'P2S' && stompClient) {
              const now = Date.now();
              const interactive = NativeBridgeModule.isInteractive?.() !== false;
              screenOffSince = trackScreenOffSince({ interactive, screenOffSince, now });
              const wasIdle = stompScreenIdle;
              stompScreenIdle = isStompScreenIdle({ interactive, screenOffSince, now });
              const retry = stompRetryPolicy({ idle: stompScreenIdle });
              stompRecoveryIntervalMs = retry.recoveryIntervalMs;
              const nextHeartbeat = nextStompHeartbeat({
                interactive,
                screenOffSince,
                now,
                current: stompHeartbeatMs,
              });
              if (nextHeartbeat != null || wasIdle !== stompScreenIdle) {
                if (nextHeartbeat != null) {
                  stompHeartbeatMs = nextHeartbeat;
                }
                if (wasIdle && !stompScreenIdle) {
                  stompWokeAt = now;
                }
                // Heartbeat and retry delay only apply through a new
                // activation; one forced restart covers connected,
                // connecting and backing-off clients alike, and on wake it
                // replaces a retry that may still be minutes away.
                logServiceLifecycle('STOMP restarting with new screen-state settings', {
                  heartbeatIncoming: stompHeartbeatMs,
                  reconnectDelay: retry.reconnectDelay,
                  idle: stompScreenIdle,
                });
                intentionalStompReconnect = stompClient.connected;
                healthPhase('restarting_stomp');
                try {
                  const outcome = await restartStompClient(stompClient, {
                    heartbeatIncoming: stompHeartbeatMs,
                    reconnectDelay: retry.reconnectDelay,
                    isCancelled: () => serviceRun.isCancellationRequested(),
                  });
                  if (outcome === 'timeout') {
                    warnServiceLifecycle('STOMP restart deactivate timed out');
                  }
                  lastStompRecoveryAt = Date.now();
                } catch (error) {
                  intentionalStompReconnect = false;
                  warnServiceLifecycle('STOMP restart failed', error);
                }
              }
            }

            if (
              server_mode === 'P2S' &&
              stompClient &&
              shouldRestartDisconnectedStomp({
                connected: stompClient.connected,
                active: stompClient.active,
                disconnectedSince: stompDisconnectedSince,
                lastRecoveryAt: lastStompRecoveryAt,
                now: Date.now(),
                recoveryIntervalMs: stompRecoveryIntervalMs,
              })
            ) {
              lastStompRecoveryAt = Date.now();
              warnServiceLifecycle(
                'STOMP recovery heartbeat restarting disconnected client',
                {
                  active: stompClient.active,
                  disconnectedSince: stompDisconnectedSince,
                },
              );
              try {
                healthPhase('recovering_stomp');
                await restartStompClient(stompClient, {
                  isCancelled: () => serviceRun.isCancellationRequested(),
                });
              } catch (error) {
                warnServiceLifecycle(
                  'STOMP recovery heartbeat failed',
                  error,
                );
              }
            }

            if (heldShares.length > 0) {
              // Not awaited: a long share send must not hold the loop's Stop
              // check and watchdog reply.
              processHeldShares().catch(error =>
                warnServiceLifecycle('held share processing failed', error),
              );
            }
            await expireP2PFragments?.();

            if (isP2PStatusMsgChanged) {
              isP2PStatusMsgChanged = false;
              await setDataInAsyncStorage(
                'p2pStatusMessage',
                await getP2PStatusMessage(),
              );
            }

            // check if ping initiated
            if (latest.echo === 'ping') {
              healthPhase('answering_watchdog');
              await setDataInAsyncStorage('echo', 'pong');
              logServiceLifecycle('watchdog ping answered');
              try {
                NativeBridgeModule.clearInactiveServiceNotification();
              } catch (error) {
                warnServiceLifecycle(
                  'failed to clear inactive service notification',
                  error,
                );
                // Clearing a stale watchdog notification must not stop syncing.
              }
            }

            // check if user wants to download files
            if (
              latest.downloadFiles === 'true' &&
              latest.filesAvailableToDownload === 'true'
            ) {
              healthPhase('saving_files');
              try {
                await setDataInAsyncStorage('downloadFiles', 'false');
                const dirPath = await getDataFromAsyncStorage('dirPath');

                // display progress notification
                await notifee.displayNotification({
                  id: 'ClipCascade_Download_Files_Progress_Notification_Id',
                  title: 'Downloading File(s)...',
                  android: {
                    channelId: 'ClipCascade_Progress',
                    smallIcon: 'ic_small_icon',
                    progress: {
                      indeterminate: true,
                    },
                  },
                });

                if (files_in_memory != null) {
                  // save files
                  await NativeBridgeModule.saveBase64Files(
                    dirPath,
                    files_in_memory,
                  );
                }
              } catch (e) {
                // Alert is displayed only when the app is open because this is called from foreground service
                Alert.alert('Error', 'Failed to download files: ' + e);
              } finally {
                await notifee.cancelNotification(
                  'ClipCascade_Download_Files_Progress_Notification_Id',
                );
              }
            }
            healthPhase('waiting_tick');
            await waitForServiceTick();
          }
        }

        await pollFlagsLoop();
      } catch (error) {
        // A runtime failure is not Stop: wsIsRunning keeps the user's intent
        // and the native service starts a fresh runner after a backoff.
        failed = true;
        warnServiceLifecycle('foreground callback failed', error);
        try {
          await setDataInAsyncStorage(
            'wsStatusMessage',
            '❌ Error: ' + error + ' (restarting)',
          );
        } catch (statusError) {
          warnServiceLifecycle('failed to record runner failure', statusError);
        }
      } finally {
        releaseResender?.();
        if (failed) {
          // Stop taking shares before reporting the held ones, so none is
          // taken into this ended run after the report.
          cleanupClipboardListeners();
        }
        try {
          await reportUnsentShares?.();
        } catch (shareError) {
          warnServiceLifecycle('failed to report unsent shares', shareError);
        }
        if (failed) {
          try {
            await cleanupTransport?.();
          } catch (cleanupError) {
            warnServiceLifecycle('transport cleanup after failure failed', cleanupError);
          }
        }
      }
    },
  );
}

// Start (or restart) clipboard sync. The native SyncForegroundService owns the
// foreground notification and runs the registered runner as a headless task.
const startSyncService = async (inputData = null) => {
  try {
    const launchReason = inputData?.launchReason
      ? String(inputData.launchReason)
      : 'USER_START';

    // Create a notification channel for download progress
    await notifee.createChannel({
      id: 'ClipCascade_Progress',
      name: 'ClipCascade Download Progress',
      importance: AndroidImportance.DEFAULT,
    });

    // Create a notification channel for connection status
    await notifee.createChannel({
      id: 'ClipCascade_Connection_Status',
      name: 'ClipCascade Connection Status',
      importance: AndroidImportance.HIGH,
    });

    logServiceLifecycle('starting native sync service', { launchReason });
    const started =
      await NativeModules.NativeBridgeModule.startSyncService(launchReason);
    if (!started) {
      return [false, 'Android did not allow the sync service to start'];
    }
    return [true, 'Foreground service is running'];
  } catch (error) {
    warnServiceLifecycle('failed to start native sync service', error);
    return [false, error];
  }
};

module.exports = startSyncService;
module.exports.runSyncServiceTask = async (data = null) => {
  await syncTaskEntry?.(data);
};
module.exports.stopSyncService = stopNativeSyncService;
