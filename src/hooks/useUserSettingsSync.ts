import { useCallback, useEffect, useRef, useState } from 'react';
import { doc, onSnapshot, setDoc } from 'firebase/firestore';
import type { User } from 'firebase/auth';
import { db } from '../lib/firebase';
import { AppSettings, DEFAULT_SETTINGS } from '../components/SettingsModal';

const SETTINGS_STORAGE_KEY = 'todo-settings';

const DEVICE_NOTIFICATION_STORAGE_KEY =
  'todo-reminder-notifications-enabled';

// Remove the device-specific setting from account-wide settings.
function getSyncableSettings(settings: Partial<AppSettings>) {
  const {
    reminderNotifications: _ignored,
    ...syncable
  } = settings;

  return syncable;
}

function loadDeviceNotificationPreference(): boolean {
  try {
    return localStorage.getItem(
      DEVICE_NOTIFICATION_STORAGE_KEY
    ) === '1';
  } catch {
    return false;
  }
}

function loadLocalSettings(): AppSettings {
  let settings: AppSettings = { ...DEFAULT_SETTINGS };

  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);

    if (raw) {
      const stored = JSON.parse(raw) as Partial<AppSettings>;

      settings = {
        ...DEFAULT_SETTINGS,
        ...getSyncableSettings(stored),
      };

      if (
        !settings.themeModeExplicit &&
        settings.themeMode === 'system'
      ) {
        settings.themeMode = 'dark';
      }
    } else {
      const legacyDark = localStorage.getItem('todo-dark');

      if (legacyDark !== null) {
        settings.themeMode =
          legacyDark === '1' ? 'dark' : 'light';
      }
    }
  } catch {
    // Ignore corrupt localStorage.
  }

  return {
    ...settings,
    reminderNotifications: loadDeviceNotificationPreference(),
  };
}

function saveLocalSettings(next: AppSettings): void {
  try {
    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify(getSyncableSettings(next))
    );

    localStorage.setItem(
      DEVICE_NOTIFICATION_STORAGE_KEY,
      next.reminderNotifications ? '1' : '0'
    );
  } catch {
    // Ignore storage errors.
  }
}

export function useUserSettingsSync(user: User | null) {
  const [appSettings, setAppSettings] =
    useState<AppSettings>(() => loadLocalSettings());

  const settingsRef = useRef<AppSettings>(appSettings);

  useEffect(() => {
    if (!user) return;

    const settingsDocRef = doc(
      db, 'users', user.uid, 'private', 'settings'
    );

    const unsub = onSnapshot(
      settingsDocRef,
      (snap) => {
        if (!snap.exists()) {
          void setDoc(
            settingsDocRef,
            {
              ...getSyncableSettings(settingsRef.current),
              updatedAtMs: Date.now(),
            },
            { merge: true }
          ).catch(() => {});

          return;
        }

        const data = snap.data() as Partial<AppSettings> & {
          updatedAtMs?: number;
        };

        const { updatedAtMs: _ignored, ...rest } = data;

        const merged: AppSettings = {
          ...DEFAULT_SETTINGS,
          ...getSyncableSettings(rest),

          // Preserve this device's preference.
          reminderNotifications:
            settingsRef.current.reminderNotifications,
        };

        settingsRef.current = merged;
        saveLocalSettings(merged);
        setAppSettings(merged);
      },
      () => {
        // Fall back to local settings.
      }
    );

    return () => unsub();
  }, [user]);

  const updateAppSettings = useCallback(
    (patch: Partial<AppSettings>) => {
      const next: AppSettings = {
        ...settingsRef.current,
        ...patch,
      };

      const syncablePatch = getSyncableSettings(patch);

      if (
        'themeMode' in patch &&
        !('themeModeExplicit' in patch)
      ) {
        next.themeModeExplicit = true;
        syncablePatch.themeModeExplicit = true;
      }

      settingsRef.current = next;
      saveLocalSettings(next);
      setAppSettings(next);

      // A device-only change does not require a Firestore write.
      if (user && Object.keys(syncablePatch).length > 0) {
        const settingsDocRef = doc(
          db, 'users', user.uid, 'private', 'settings'
        );

        void setDoc(
          settingsDocRef,
          {
            ...syncablePatch,
            updatedAtMs: Date.now(),
          },
          { merge: true }
        ).catch(() => {
          // Ignore offline write errors.
        });
      }
    },
    [user]
  );

  return { appSettings, updateAppSettings };
}
