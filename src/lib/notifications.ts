import { deleteDoc, doc, setDoc } from 'firebase/firestore';
import {
  getMessaging,
  getToken,
  isSupported,
  Messaging,
  onMessage,
} from 'firebase/messaging';
import { app, auth, db, isFirebaseConfigured } from './firebase';

const TOKEN_ID_STORAGE_KEY = 'todo-fcm-token-id';
const VAPID_KEY = import.meta.env.VITE_FIREBASE_VAPID_KEY as string | undefined;
const NOTIFY_WORKER_URL = (import.meta.env.VITE_NOTIFY_WORKER_URL as string | undefined)?.replace(/\/+$/, '');

export type NotificationSetupStatus =
  | 'granted'
  | 'denied'
  | 'default'
  | 'unsupported'
  | 'missing-vapid';

let messagingPromise: Promise<Messaging | null> | null = null;
//key is the user's UID, and the value is the ongoing registration promise.
const pendingRegistrations = new Map<
  string,
  Promise<NotificationSetupStatus>
>();

async function getMessagingInstance(): Promise<Messaging | null> {
  if (!isFirebaseConfigured || typeof window === 'undefined') return null;
  if (!('Notification' in window) || !('serviceWorker' in navigator)) {
    return null;
  }
  if (!messagingPromise) {
    messagingPromise = isSupported()
      .then((supported) => (supported ? getMessaging(app) : null))
      .catch(() => null);
  }
  return messagingPromise;
}

function getPlatformLabel(): string {
  const ua = navigator.userAgent || '';
  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  const prefix = isStandalone ? 'pwa' : 'web';
  if (/iPhone|iPad|iPod/i.test(ua)) return `${prefix}-ios`;
  if (/Android/i.test(ua)) return `${prefix}-android`;
  if (/Mac/i.test(ua)) return `${prefix}-mac`;
  if (/Windows/i.test(ua)) return `${prefix}-windows`;
  return `${prefix}-other`;
}

async function hashToken(token: string): Promise<string> {
  const data = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .slice(0, 16)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function isNotificationApiSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'Notification' in window &&
    'serviceWorker' in navigator
  );
}

export function isIosNonStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const isIos = /iPhone|iPad|iPod/i.test(navigator.userAgent || '');
  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return isIos && !isStandalone;
}

async function registerDevicePushTokenInternal(
  uid: string
): Promise<NotificationSetupStatus> {
  if (!isNotificationApiSupported()) return 'unsupported';

  if (Notification.permission !== 'granted') {
    return Notification.permission;
  }

  if (!VAPID_KEY || VAPID_KEY.includes('PASTE_YOUR')) {
    return 'missing-vapid';
  }

  const messaging = await getMessagingInstance();
  if (!messaging) return 'unsupported';

  const serviceWorkerRegistration =
    await navigator.serviceWorker.ready;

  let token = '';

  try {
    token = await getToken(messaging, {
      vapidKey: VAPID_KEY,
      serviceWorkerRegistration,
    });
  } catch (err) {
    console.warn('FCM getToken failed:', err);
    return 'unsupported';
  }

  if (!token) return 'unsupported';

  const tokenId = await hashToken(token);

  try {
    await setDoc(
      doc(db, 'users', uid, 'fcmTokens', tokenId),
      {
        token,
        platform: getPlatformLabel(),
        updatedAtMs: Date.now(),
      },
      { merge: true }
    );

    localStorage.setItem(TOKEN_ID_STORAGE_KEY, tokenId);
  } catch (err) {
    console.error('FCM token registration failed:', err);
    throw err;
  }

  return 'granted';
}

export function registerDevicePushToken(
  uid: string
): Promise<NotificationSetupStatus> {
  const pending = pendingRegistrations.get(uid);

  if (pending) {
    return pending;
  }

  const promise = registerDevicePushTokenInternal(uid)
    .finally(() => {
      pendingRegistrations.delete(uid);
    });

  pendingRegistrations.set(uid, promise);

  return promise;
}

export async function requestAndEnableNotifications(
  uid: string
): Promise<NotificationSetupStatus> {
  if (!isNotificationApiSupported()) return 'unsupported';

  if (Notification.permission === 'denied') {
    return 'denied';
  }

  const permission =
    Notification.permission === 'granted'
      ? 'granted'
      : await Notification.requestPermission();

  if (permission !== 'granted') {
    return permission;
  }

  return registerDevicePushToken(uid);
}

// TODO: Implement complete FCM token lifecycle management.
// Currently, disabling notifications only removes the token document
// from Firestore without revoking the underlying FCM registration.
//
// Future improvements:
// - Safely revoke FCM tokens using the existing custom service worker (sw.js).
// - Unsubscribe the browser from push notifications when disabled.
// - Prevent direct FCM messages from reaching disabled devices.
// - Handle token cleanup failures when offline and retry on reconnect.
// - Clean up device tokens when signing out or switching accounts.
// - Remove stale tokens when FCM tokens are refreshed or rotated.
//
// Avoid restoring deleteToken() without resolving the service worker
// registration issue, which causes Firebase to request the nonexistent
// firebase-messaging-sw.js and encounter a text/html MIME type error.
export async function unregisterDevicePushToken(
  uid: string
): Promise<void> {
  // Wait for any ongoing registration to finish first.
  const pending = pendingRegistrations.get(uid);

  if (pending) {
    try {
      await pending;
    } catch {
      // Continue with cleanup if registration failed.
    }
  }

  const tokenId = localStorage.getItem(TOKEN_ID_STORAGE_KEY);

  if (!tokenId) {
    return;
  }

  try {
    await deleteDoc(
      doc(db, 'users', uid, 'fcmTokens', tokenId)
    );

    localStorage.removeItem(TOKEN_ID_STORAGE_KEY);
  } catch (err) {
    console.warn(
      '[FCM] Failed to remove token from Firestore:',
      err
    );

    throw err;
  }
}

export async function showLocalNotification(
  title: string,
  body: string,
  taskId?: string,
  details: {
    url?: string;
    tag?: string;
  } = {}
): Promise<void> {
  if (!isNotificationApiSupported() || Notification.permission !== 'granted') {
    return;
  }
  const options: NotificationOptions = {
    body,
    icon: '/icon.svg',
    badge: '/icon.svg',
    tag: details.tag ?? (taskId ? `todo-reminder-${taskId}` : 'todo-reminder'),
    data: {
      url: details.url ?? '/',
      taskId: taskId ?? null,
    },
  };
  try {
    const reg = await navigator.serviceWorker.ready;
    await reg.showNotification(title, options);
  } catch {
    const notification = new Notification(
      title,
      options
    );

    if (details.url) {
      notification.onclick = () => {
        window.focus();
        window.location.assign(details.url!);
        notification.close();
      };
    }
  }
}

export async function subscribeForegroundMessages(
  isListMuted?: (listId: string) => boolean
): Promise<() => void> {
  const messaging = await getMessagingInstance();
  if (!messaging) return () => {};

  return onMessage(messaging, (payload) => {
    if (payload.data?.kind === 'daily-due') {
      const expiresAtMs = Number(
        payload.data.expiresAtMs
      );

      if (
        !Number.isFinite(expiresAtMs) ||
        Date.now() >= expiresAtMs
      ) {
        return;
      }

      void showLocalNotification(
        'ToDo',
        'You have tasks due today',
        undefined,
        {
          url: '/tasks/my-day',
          tag: `todo-daily-due-${payload.data.date}`,
        }
      );

      return;
    }
    const listId = payload.data?.listId;
    if (listId && isListMuted?.(listId)) return;
    const title =
      payload.data?.title || payload.notification?.title || 'ToDo Reminder';
    const body =
      payload.data?.body ||
      payload.notification?.body ||
      'You have a scheduled task reminder.';
    const taskId = payload.data?.taskId;
    void showLocalNotification(title, body, taskId);
  });
}

export async function notifyListCollaborators(params: {
  listId: string;
  itemId?: string;
  action: 'completed' | 'reopened' | 'added';
  text: string;
}): Promise<void> {
  if (!NOTIFY_WORKER_URL || !auth.currentUser) return;
  try {
    const idToken = await auth.currentUser.getIdToken();
    await fetch(`${NOTIFY_WORKER_URL}/notify-share`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify(params),
    });
  } catch {
    // Non-blocking: ignore offline or network errors
  }
}
