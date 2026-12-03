export interface Env {
  FIREBASE_PROJECT_ID: string;
  FIREBASE_CLIENT_EMAIL: string;
  FIREBASE_PRIVATE_KEY: string;
  REMINDER_RUN_SECRET?: string;
}

/**
 * Reminder delivery state model (stored on each item document):
 * - reminderNotified: boolean (true when delivered or permanently skipped)
 * - reminderStatus: 'pending' | 'claimed' | 'delivered' | 'retry' | 'skipped'
 * - Reminders expire one hour after reminderAtMs.
 * - A maximum of eight failed processing attempts is allowed.
 * - reminderClaimedAtMs: number | null (lease acquisition time)
 * - reminderClaimExpiresAtMs: number | null (lease expiration; expired claims recover automatically)
 * - reminderAttempts: number (retry count)
 * - reminderNextRetryAtMs: number | null (earliest timestamp for next retry)
 * - reminderLastError: string | null (short error code, never raw credentials/tokens)
 * - reminderDeliveredTokenIds: string[] (device token doc IDs that already accepted this reminder)
 *
 * Delivery policy: per-device at-least-once with deduplication via reminderDeliveredTokenIds.
 * If a worker crashes after FCM accepts a message but before Firestore records success, the lease
 * expires and a subsequent run retries; once recorded in reminderDeliveredTokenIds, that device is
 * skipped on retries for other failing devices.
 */
export const REMINDER_LEASE_MS = 2 * 60 * 1000; // 2 minutes
export const REMINDER_DEFAULT_PAGE_SIZE = 100;
export const REMINDER_DEFAULT_MAX_BATCHES = 10;
export const REMINDER_MAX_RETRY_ATTEMPTS = 8;
export const REMINDER_MAX_AGE_MS = 60 * 60 * 1000;

export function getDailyDueWindow(
  nowMs: number,
  time: string,
  timeZone: string
): {
  date: string;
  expiresAtMs: number;
} | null {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    return null;
  }

  if (!timeZone) return null;

  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });

    const getParts = (ms: number) => {
      const parts = formatter.formatToParts(new Date(ms));

      const get = (type: string) =>
        parts.find((p) => p.type === type)?.value ?? '';

      return {
        date: `${get('year')}-${get('month')}-${get('day')}`,
        time: `${get('hour')}:${get('minute')}`,
        minutes: Number(get('hour')) * 60 + Number(get('minute')),
      };
    };

    const minuteStart = Math.floor(nowMs / 60_000) * 60_000;
    const current = getParts(minuteStart);

    const [hour, minute] = time.split(':').map(Number);
    const scheduledMinutes = hour * 60 + minute;

    const elapsedMinutes =
      current.minutes - scheduledMinutes;

    let scheduledAtMs: number | null = null;

    // Normal case: derive the scheduled instant directly.
    if (elapsedMinutes >= 0 && elapsedMinutes < 60) {
      const candidate =
        minuteStart - elapsedMinutes * 60_000;

      const parts = getParts(candidate);

      if (parts.date === current.date && parts.time === time) {
        scheduledAtMs = candidate;
      }
    }

    // Handle a clock change during the preceding hour.
    if (scheduledAtMs === null) {
      const earlier = getParts(minuteStart - 59 * 60_000);

      if (
        earlier.date === current.date &&
        current.minutes - earlier.minutes !== 59
      ) {
        for (let i = 59; i >= 0; i--) {
          const candidate = minuteStart - i * 60_000;
          const parts = getParts(candidate);

          if (
            parts.date === current.date &&
            parts.time === time
          ) {
            scheduledAtMs = candidate;
            break;
          }
        }
      }
    }

    if (scheduledAtMs === null) return null;

    const expiresAtMs = Math.min(
      scheduledAtMs + REMINDER_MAX_AGE_MS,
      minuteStart + (1440 - current.minutes) * 60_000
    );

    if (nowMs >= expiresAtMs) return null;

    return {
      date: current.date,
      expiresAtMs,
    };
  } catch {
    return null;
  }
}

async function hasTasksDueToday(
  accessToken: string,
  projectId: string,
  uid: string,
  today: string,
  mutedListIds: string[]
): Promise<boolean> {
  const base =
    `https://firestore.googleapis.com/v1/projects/${projectId}` +
    '/databases/(default)/documents';

  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
  };

  const muted = new Set(mutedListIds);
  const membershipCache = new Map<string, boolean>();

  for (const field of ['ownerUid', 'assignedTo']) {
    const res = await fetch(`${base}:runQuery`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        structuredQuery: {
          from: [
            {
              collectionId: 'items',
              allDescendants: true,
            },
          ],
          where: {
            compositeFilter: {
              op: 'AND',
              filters: [
                {
                  fieldFilter: {
                    field: { fieldPath: field },
                    op: 'EQUAL',
                    value: { stringValue: uid },
                  },
                },
                {
                  fieldFilter: {
                    field: { fieldPath: 'done' },
                    op: 'EQUAL',
                    value: { booleanValue: false },
                  },
                },
                {
                  fieldFilter: {
                    field: { fieldPath: 'dueDate' },
                    op: 'EQUAL',
                    value: { stringValue: today },
                  },
                },
              ],
            },
          },
        },
      }),
    });

    if (!res.ok) {
      throw new Error(`DAILY_TASK_LOOKUP_${res.status}`);
    }

    const rows =
      (await res.json()) as FirestoreRunQueryRow[];

    for (const row of rows) {
      const task = row.document;
      if (!task) continue;

      const fields = task.fields ?? {};

      if (getNumericField(fields, 'deletedAtMs') !== null) {
        continue;
      }

      const match = task.name.match(
        /\/lists\/([^/]+)\/items\/[^/]+$/
      );

      if (!match) continue;

      const listId = match[1];

      if (muted.has(listId)) continue;

      let accessible = membershipCache.get(listId);

      if (accessible === undefined) {
        const listRes = await fetch(
          `${base}/lists/${encodeURIComponent(listId)}`,
          { headers }
        );

        if (listRes.status === 404) {
          membershipCache.set(listId, false);
          continue;
        }

        if (!listRes.ok) {
          throw new Error(
            `DAILY_LIST_LOOKUP_${listRes.status}`
          );
        }

        const list =
          (await listRes.json()) as FirestoreDocument;

        const listFields = list.fields ?? {};

        accessible =
          listFields.ownerUid?.stringValue === uid ||
          getStringArrayField(
            listFields,
            'memberUids'
          ).includes(uid);

        membershipCache.set(listId, accessible);
      }

      if (accessible) return true;
    }
  }

  return false;
}

interface FirestoreFieldValue {
  stringValue?: string;
  booleanValue?: boolean;
  integerValue?: string;
  doubleValue?: number;
  nullValue?: null;
  arrayValue?: { values?: FirestoreFieldValue[] };
  referenceValue?: string;
}

interface FirestoreDocument {
  name: string;
  updateTime?: string;
  fields?: Record<string, FirestoreFieldValue>;
}

interface FirestoreRunQueryRow {
  document?: FirestoreDocument;
}

export interface ProcessDueRemindersOptions {
  nowMs?: number;
  pageSize?: number;
  maxBatches?: number;
  leaseDurationMs?: number;
}

export interface ProcessDueRemindersResult {
  checked: number;
  claimed: number;
  sent: number;
  delivered: number;
  retried: number;
  skipped: number;
  batches: number;
  hasMore: boolean;
}

export function computeRetryBackoffMs(attempts: number): number {
  const clamped = Math.max(1, Math.min(attempts, REMINDER_MAX_RETRY_ATTEMPTS));
  // 1m, 2m, 4m, 8m, 16m, 32m, 60m, 60m
  return Math.min(60 * 60 * 1000, Math.pow(2, clamped - 1) * 60 * 1000);
}

export function isPermanentInvalidTokenError(status: number, bodyText: string): boolean {
  if (status !== 400 && status !== 404) return false;
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: {
        message?: string;
        status?: string;
        details?: Array<{ errorCode?: string }>;
      };
    };
    const errorCodes = (parsed.error?.details ?? [])
      .map((d) => d.errorCode)
      .filter((c): c is string => Boolean(c));
    if (errorCodes.includes('UNREGISTERED')) {
      return true;
    }
    const msg = (parsed.error?.message ?? '').toLowerCase();
    if (
      status === 400 &&
      (parsed.error?.status === 'INVALID_ARGUMENT' || errorCodes.includes('INVALID_ARGUMENT')) &&
      (msg.includes('registration token') || msg.includes('not a valid fcm'))
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function getNumericField(fields: Record<string, FirestoreFieldValue>, key: string): number | null {
  const v = fields[key];
  if (!v) return null;
  if (typeof v.doubleValue === 'number') return v.doubleValue;
  if (typeof v.integerValue === 'string') {
    const parsed = Number(v.integerValue);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function getStringArrayField(fields: Record<string, FirestoreFieldValue>, key: string): string[] {
  const values = fields[key]?.arrayValue?.values ?? [];
  return values.map((v) => v.stringValue).filter((s): s is string => Boolean(s));
}

async function isListMutedForUser(
  accessToken: string,
  projectId: string,
  uid: string,
  listId: string
): Promise<boolean> {
  if (!listId) return false;

  const firestoreBase =
    `https://firestore.googleapis.com/v1/projects/${projectId}` +
    `/databases/(default)/documents`;

  const settingsRes = await fetch(
    `${firestoreBase}/users/${uid}/private/settings`,
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    }
  );

  // Users without a settings document have no muted lists.
  if (settingsRes.status === 404) {
    return false;
  }

  if (!settingsRes.ok) {
    throw new Error(
      `SETTINGS_LOOKUP_${settingsRes.status}`
    );
  }

  const settingsDoc =
    (await settingsRes.json()) as FirestoreDocument;

  const mutedListIds = getStringArrayField(
    settingsDoc.fields ?? {},
    'mutedListIds'
  );

  return mutedListIds.includes(listId);
}

function toFirestoreStringArray(values: string[]): FirestoreFieldValue {
  return {
    arrayValue: {
      values: values.map((s) => ({ stringValue: s })),
    },
  };
}

function logReminderEvent(event: Record<string, unknown>): void {
  console.log(JSON.stringify(event));
}

async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

async function isAuthorizedManualRun(request: Request, env: Env): Promise<boolean> {
  const configuredSecret = env.REMINDER_RUN_SECRET?.trim();
  if (!configuredSecret) return false;
  const authHeader = request.headers.get('Authorization') || '';
  if (!authHeader.startsWith('Bearer ')) return false;
  const suppliedSecret = authHeader.slice(7).trim();
  if (!suppliedSecret) return false;
  return timingSafeEqualStrings(suppliedSecret, configuredSecret);
}

function base64UrlEncode(input: ArrayBuffer | Uint8Array | string): string {
  const bytes =
    typeof input === 'string'
      ? new TextEncoder().encode(input)
      : input instanceof Uint8Array
        ? input
        : new Uint8Array(input);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function importPrivateKey(pem: string): Promise<CryptoKey> {
  const cleaned = pem.trim().replace(/^["']|["']$/g, '');
  const normalized = cleaned.replace(/\\n/g, '\n');
  const body = normalized
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/[^A-Za-z0-9+/=]/g, '');
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return crypto.subtle.importKey(
    'pkcs8',
    bytes.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

async function getGoogleAccessToken(env: Env): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64UrlEncode(
    JSON.stringify({
      iss: env.FIREBASE_CLIENT_EMAIL,
      scope:
        'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })
  );
  const unsigned = `${header}.${claim}`;
  const key = await importPrivateKey(env.FIREBASE_PRIVATE_KEY);
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(unsigned)
  );
  const jwt = `${unsigned}.${base64UrlEncode(signature)}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });
  if (!res.ok) {
    throw new Error(`OAuth token error: ${res.status} ${await res.text()}`);
  }
  const data = (await res.json()) as { access_token: string };
  return data.access_token;
}

async function patchDocumentFields(
  accessToken: string,
  docName: string,
  fields: Record<string, FirestoreFieldValue>,
  updateTimePrecondition?: string
): Promise<Response> {
  const params = new URLSearchParams();
  for (const key of Object.keys(fields)) {
    params.append('updateMask.fieldPaths', key);
  }
  if (updateTimePrecondition) {
    params.set('currentDocument.updateTime', updateTimePrecondition);
  }
  return fetch(`https://firestore.googleapis.com/v1/${docName}?${params.toString()}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fields }),
  });
}

async function skipClaimedReminder(
  accessToken: string,
  docName: string,
  reason:
    | 'LIST_MUTED'
    | 'NO_DEVICE_TOKENS'
    | 'MAX_RETRIES_EXCEEDED'
    | 'REMINDER_EXPIRED',
  updateTimePrecondition?: string
): Promise<Response> {
  return patchDocumentFields(
    accessToken,
    docName,
    {
      reminderNotified: { booleanValue: true },
      reminderStatus: { stringValue: 'skipped' },
      reminderClaimedAtMs: { nullValue: null },
      reminderClaimExpiresAtMs: { nullValue: null },
      reminderNextRetryAtMs: { nullValue: null },
      reminderLastError: { stringValue: reason },
    },
    updateTimePrecondition
  );
}

export async function processDueReminders(
  env: Env,
  options: ProcessDueRemindersOptions = {}
): Promise<ProcessDueRemindersResult> {
  if (!env.FIREBASE_PROJECT_ID || !env.FIREBASE_CLIENT_EMAIL || !env.FIREBASE_PRIVATE_KEY) {
    throw new Error(
      'Missing required secrets: FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, or FIREBASE_PRIVATE_KEY'
    );
  }
  const accessToken = await getGoogleAccessToken(env);
  const projectId = env.FIREBASE_PROJECT_ID;
  const firestoreBase = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`;
  const nowMs = options.nowMs ?? Date.now();
  const pageSize = Math.max(1, options.pageSize ?? REMINDER_DEFAULT_PAGE_SIZE);
  const maxBatches = Math.max(1, options.maxBatches ?? REMINDER_DEFAULT_MAX_BATCHES);
  const leaseDurationMs = options.leaseDurationMs ?? REMINDER_LEASE_MS;

  let checked = 0;
  let claimed = 0;
  let sentCount = 0;
  let deliveredCount = 0;
  let retriedCount = 0;
  let skippedCount = 0;
  let batches = 0;
  let hasMore = false;
  let cursor: { reminderAtMs: FirestoreFieldValue; docName: string } | null = null;

  for (let batchIndex = 0; batchIndex < maxBatches; batchIndex++) {
    const structuredQuery: Record<string, unknown> = {
      from: [{ collectionId: 'items', allDescendants: true }],
      where: {
        compositeFilter: {
          op: 'AND',
          filters: [
            {
              fieldFilter: {
                field: { fieldPath: 'done' },
                op: 'EQUAL',
                value: { booleanValue: false },
              },
            },
            {
              fieldFilter: {
                field: { fieldPath: 'reminderNotified' },
                op: 'EQUAL',
                value: { booleanValue: false },
              },
            },
            {
              fieldFilter: {
                field: { fieldPath: 'reminderAtMs' },
                op: 'LESS_THAN_OR_EQUAL',
                value: { integerValue: String(nowMs) },
              },
            },
          ],
        },
      },
      orderBy: [
        { field: { fieldPath: 'reminderAtMs' }, direction: 'ASCENDING' },
        { field: { fieldPath: '__name__' }, direction: 'ASCENDING' },
      ],
      limit: pageSize,
    };

    if (cursor) {
      structuredQuery.startAt = {
        values: [cursor.reminderAtMs, { referenceValue: cursor.docName }],
        before: false,
      };
    }

    const queryRes = await fetch(`${firestoreBase}:runQuery`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ structuredQuery }),
    });

    if (!queryRes.ok) {
      throw new Error(`Firestore runQuery failed: ${queryRes.status} ${await queryRes.text()}`);
    }

    batches++;
    const rows = (await queryRes.json()) as FirestoreRunQueryRow[];
    const docs = rows.map((r) => r.document).filter((d): d is FirestoreDocument => Boolean(d));
    checked += docs.length;

    if (docs.length === 0) {
      break;
    }

    const lastDoc = docs[docs.length - 1];
    const lastReminderField = lastDoc.fields?.reminderAtMs;
    if (lastReminderField) {
      cursor = { reminderAtMs: lastReminderField, docName: lastDoc.name };
    }

    for (const doc of docs) {
      const fields = doc.fields ?? {};
      const taskId = doc.name.split('/').pop() || '';

      if (getNumericField(fields, 'deletedAtMs') !== null) {
        skippedCount++;
        continue;
      }

      const ownerUid = fields.ownerUid?.stringValue;
      if (!ownerUid) {
        skippedCount++;
        continue;
      }

      const reminderAtMs =
        getNumericField(fields, 'reminderAtMs');

      const expiresAtMs =
        reminderAtMs === null
          ? nowMs
          : reminderAtMs + REMINDER_MAX_AGE_MS;

      const prevAttempts =
        getNumericField(fields, 'reminderAttempts') ?? 0;

      const expirationReason =
        nowMs >= expiresAtMs
          ? 'REMINDER_EXPIRED'
          : prevAttempts >= REMINDER_MAX_RETRY_ATTEMPTS
            ? 'MAX_RETRIES_EXCEEDED'
            : null;

      const nextRetryAtMs =
        getNumericField(fields, 'reminderNextRetryAtMs');

      if (
        !expirationReason &&
        nextRetryAtMs !== null &&
        nextRetryAtMs > nowMs
      ) {
        skippedCount++;
        continue;
      }

      const status = fields.reminderStatus?.stringValue;
      const claimExpiresAtMs = getNumericField(fields, 'reminderClaimExpiresAtMs');
      if (status === 'claimed' && claimExpiresAtMs !== null && claimExpiresAtMs > nowMs) {
        skippedCount++;
        continue;
      }

      // Acquire lease atomically using document updateTime precondition when available
      const claimRes = await patchDocumentFields(
        accessToken,
        doc.name,
        {
          reminderStatus: { stringValue: 'claimed' },
          reminderClaimedAtMs: { integerValue: String(nowMs) },
          reminderClaimExpiresAtMs: { integerValue: String(nowMs + leaseDurationMs) },
        },
        doc.updateTime
      );
      if (!claimRes.ok) {
        skippedCount++;
        logReminderEvent({ event: 'reminder_claim_skipped', taskId, status: claimRes.status });
        continue;
      }
      claimed++;

      const text = fields.text?.stringValue || 'You have a scheduled task reminder.';
      const listId = fields.listId?.stringValue || '';
      const previouslyDelivered = new Set(getStringArrayField(fields, 'reminderDeliveredTokenIds'));

      // Use the claimed document version to avoid finalizing
      // a reminder that was edited while being processed.
      const claimedDoc =
        (await claimRes.json()) as FirestoreDocument;

      if (expirationReason) {
        const skipRes = await skipClaimedReminder(
          accessToken,
          doc.name,
          expirationReason,
          claimedDoc.updateTime
        );

        if (!skipRes.ok) {
          logReminderEvent({
            event: 'reminder_skip_failed',
            taskId,
            status: skipRes.status,
          });

          continue;
        }

        skippedCount++;

        logReminderEvent({
          event: 'reminder_skipped',
          taskId,
          reason: expirationReason,
          attempts: prevAttempts,
        });

        continue;
      }

      const recordFailure = async (
        reason: string,
        deliveredTokenIds = Array.from(previouslyDelivered)
      ): Promise<void> => {
        const nextAttempts = prevAttempts + 1;

        const terminalReason =
          nowMs >= expiresAtMs
            ? 'REMINDER_EXPIRED'
            : nextAttempts >= REMINDER_MAX_RETRY_ATTEMPTS
              ? 'MAX_RETRIES_EXCEEDED'
              : null;

        const nextRetryAtMs = Math.min(
          nowMs + computeRetryBackoffMs(nextAttempts),
          expiresAtMs
        );

        const patchRes = await patchDocumentFields(
          accessToken,
          doc.name,
          {
            reminderNotified: {
              booleanValue: terminalReason !== null,
            },

            reminderStatus: {
              stringValue: terminalReason ? 'skipped' : 'retry',
            },

            reminderClaimedAtMs: { nullValue: null },

            reminderClaimExpiresAtMs: { nullValue: null },

            reminderAttempts: {
              integerValue: String(nextAttempts),
            },

            reminderNextRetryAtMs: terminalReason
              ? { nullValue: null }
              : { integerValue: String(nextRetryAtMs) },

            reminderLastError: {
              stringValue: terminalReason ?? reason,
            },

            reminderDeliveredTokenIds:
              toFirestoreStringArray(deliveredTokenIds),
          },
          claimedDoc.updateTime
        );

        if (!patchRes.ok) {
          logReminderEvent({
            event: 'reminder_failure_update_failed',
            taskId,
            status: patchRes.status,
          });

          return;
        }

        if (terminalReason) {
          skippedCount++;
        } else {
          retriedCount++;
        }

        logReminderEvent({
          event: terminalReason
            ? 'reminder_skipped'
            : 'reminder_retry',
          taskId,
          reason: terminalReason ?? reason,
          attempts: nextAttempts,
          deliveredDevices: deliveredTokenIds.length,
        });
      };

      // Check the task owner's account-wide list preference.
      let listMuted: boolean;

      try {
        listMuted = await isListMutedForUser(
          accessToken,
          projectId,
          ownerUid,
          listId
        );
      } catch {
        await recordFailure('SETTINGS_LOOKUP_FAILED');
        continue;
      }

      if (listMuted) {
        const skipRes = await skipClaimedReminder(
          accessToken,
          doc.name,
          'LIST_MUTED',
          claimedDoc.updateTime
        );

        if (!skipRes.ok) {
          logReminderEvent({
            event: 'reminder_skip_failed',
            taskId,
            status: skipRes.status,
          });

          continue;
        }

        skippedCount++;

        logReminderEvent({
          event: 'reminder_skipped',
          taskId,
          reason: 'LIST_MUTED',
        });

        continue;
      }

      let tokensRes: Response;
      try {
        tokensRes = await fetch(
          `${firestoreBase}/users/${ownerUid}/fcmTokens`,
          {
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          }
        );
      } catch {
        await recordFailure('TOKEN_LOOKUP_NETWORK_ERROR');
        continue;
      }

      if (!tokensRes.ok) {
        await recordFailure(`TOKEN_LOOKUP_${tokensRes.status}`);
        continue;
      }

      const tokensData = (await tokensRes.json()) as {
        documents?: Array<{ name: string; fields?: { token?: { stringValue?: string } } }>;
      };

      const tokenDocs = (tokensData.documents ?? []).filter((td) => Boolean(td.fields?.token?.stringValue));
      if (tokenDocs.length === 0) {
        const skipRes = await skipClaimedReminder(
          accessToken,
          doc.name,
          'NO_DEVICE_TOKENS',
          claimedDoc.updateTime
        );

        if (!skipRes.ok) {
          logReminderEvent({
            event: 'reminder_skip_failed',
            taskId,
            status: skipRes.status,
          });

          continue;
        }

        skippedCount++;

        logReminderEvent({
          event: 'reminder_skipped',
          taskId,
          reason: 'NO_DEVICE_TOKENS',
        });

        continue;
      }

      const deliveredIds = new Set(previouslyDelivered);
      let transientFailures = 0;
      let invalidTokensRemoved = 0;
      let lastFcmError = '';

      for (const tokenDoc of tokenDocs) {
        const tokenId = tokenDoc.name.split('/').pop() || tokenDoc.name;
        if (deliveredIds.has(tokenId)) {
          continue;
        }
        const fcmToken = tokenDoc.fields!.token!.stringValue!;

        let fcmRes: Response;
        try {
          fcmRes = await fetch(
            `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                message: {
                  token: fcmToken,
                  data: {
                    title: 'Task Reminder',
                    body: text,
                    taskId,
                    listId,
                    url: '/',
                  },
                  webpush: {
                    headers: { Urgency: 'high' },
                  },
                },
              }),
            }
          );
        } catch {
          transientFailures++;
          lastFcmError = 'FCM_NETWORK_ERROR';
          continue;
        }

        if (fcmRes.ok) {
          sentCount++;
          deliveredIds.add(tokenId);
        } else {
          const errText = await fcmRes.text();
          if (isPermanentInvalidTokenError(fcmRes.status, errText)) {
            invalidTokensRemoved++;
            await fetch(`https://firestore.googleapis.com/v1/${tokenDoc.name}`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${accessToken}` },
            });
          } else {
            transientFailures++;
            lastFcmError = `FCM_HTTP_${fcmRes.status}`;
          }
        }
      }

      const deliveredList = Array.from(deliveredIds);

      if (deliveredList.length > 0 && transientFailures === 0) {
        const deliveredRes = await patchDocumentFields(
          accessToken,
          doc.name,
          {
            reminderNotified: { booleanValue: true },
            reminderStatus: { stringValue: 'delivered' },
            reminderClaimedAtMs: { nullValue: null },
            reminderClaimExpiresAtMs: { nullValue: null },
            reminderNextRetryAtMs: { nullValue: null },
            reminderLastError: { nullValue: null },
            reminderDeliveredTokenIds:
              toFirestoreStringArray(deliveredList),
          },
          claimedDoc.updateTime
        );

        if (deliveredRes.ok) {
          deliveredCount++;

          logReminderEvent({
            event: 'reminder_delivered',
            taskId,
            deliveredDevices: deliveredList.length,
            invalidTokensRemoved,
          });
        } else {
          logReminderEvent({
            event: 'reminder_delivery_update_failed',
            taskId,
            status: deliveredRes.status,
          });
        }
      } else {
        const reason =
          deliveredList.length > 0
            ? 'PARTIAL_FCM_FAILURE'
            : transientFailures > 0
              ? lastFcmError || 'FCM_SEND_FAILED'
              : 'ALL_TOKENS_INVALID';

        await recordFailure(reason, deliveredList);
      }
    }

    if (docs.length < pageSize) {
      hasMore = false;
      break;
    }
    hasMore = batchIndex === maxBatches - 1;
  }

  return {
    checked,
    claimed,
    sent: sentCount,
    delivered: deliveredCount,
    retried: retriedCount,
    skipped: skippedCount,
    batches,
    hasMore,
  };
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

function base64UrlDecode(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function verifyFirebaseIdToken(
  idToken: string,
  projectId: string
): Promise<{ uid: string; name: string }> {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('Invalid ID token format');

  const header = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[0]))) as {
    alg?: string;
    kid?: string;
  };
  const payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[1]))) as {
    iss?: string;
    aud?: string;
    sub?: string;
    exp?: number;
    name?: string;
    email?: string;
  };

  const now = Math.floor(Date.now() / 1000);
  if (header.alg !== 'RS256' || !header.kid) throw new Error('Unsupported token algorithm');
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    throw new Error('Invalid token issuer');
  }
  if (payload.aud !== projectId) throw new Error('Invalid token audience');
  if (!payload.sub) throw new Error('Missing token subject');
  if (!payload.exp || payload.exp <= now) throw new Error('Token expired');

  const jwksRes = await fetch(
    'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'
  );
  if (!jwksRes.ok) throw new Error('Failed to fetch Google JWKs');
  const jwks = (await jwksRes.json()) as { keys: Array<JsonWebKey & { kid?: string }> };
  const jwk = jwks.keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('Matching JWK not found');

  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );
  const sigBytes = base64UrlDecode(parts[2]);
  const signedData = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, sigBytes, signedData);
  if (!valid) throw new Error('Invalid token signature');

  return {
    uid: payload.sub,
    name: payload.name || payload.email?.split('@')[0] || 'A collaborator',
  };
}

export async function sendFcmToUser(
  accessToken: string,
  projectId: string,
  uid: string,
  dataPayload: Record<string, string>
): Promise<number> {
  const listId = dataPayload.listId;

  if (listId) {
    try {
      const muted = await isListMutedForUser(
        accessToken,
        projectId,
        uid,
        listId
      );

      if (muted) {
        return 0;
      }
    } catch (err) {
      console.warn(
        'Unable to check recipient notification preferences:',
        err
      );

      return 0;
    }
  }

  const firestoreBase = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`;
  const tokensRes = await fetch(`${firestoreBase}/users/${uid}/fcmTokens`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!tokensRes.ok) return 0;

  const tokensData = (await tokensRes.json()) as {
    documents?: Array<{ name: string; fields?: { token?: { stringValue?: string } } }>;
  };

  let sent = 0;
  for (const tokenDoc of tokensData.documents ?? []) {
    const fcmToken = tokenDoc.fields?.token?.stringValue;
    if (!fcmToken) continue;

    const fcmRes = await fetch(
      `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: {
            token: fcmToken,
            data: dataPayload,
            webpush: {
              headers: { Urgency: 'high' },
            },
          },
        }),
      }
    );

    if (fcmRes.ok) {
      sent++;
    } else {
      const errText = await fcmRes.text();
      if (isPermanentInvalidTokenError(fcmRes.status, errText)) {
        await fetch(`https://firestore.googleapis.com/v1/${tokenDoc.name}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${accessToken}` },
        });
      }
    }
  }
  return sent;
}

async function notifyShareActivity(
  env: Env,
  actorUid: string,
  actorName: string,
  body: { listId?: string; itemId?: string; action?: string; text?: string }
): Promise<{ sent: number }> {
  const { listId, itemId = '', action = 'updated', text = 'a task' } = body;
  if (!listId) throw new Error('Missing listId');

  const accessToken = await getGoogleAccessToken(env);
  const projectId = env.FIREBASE_PROJECT_ID;
  const firestoreBase = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`;

  const listRes = await fetch(`${firestoreBase}/lists/${listId}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!listRes.ok) throw new Error('List not found');

  const listDoc = (await listRes.json()) as {
    fields?: {
      title?: { stringValue?: string };
      ownerUid?: { stringValue?: string };
      memberUids?: { arrayValue?: { values?: Array<{ stringValue?: string }> } };
    };
  };

  const listTitle = listDoc.fields?.title?.stringValue || 'Shared List';
  const ownerUid = listDoc.fields?.ownerUid?.stringValue;
  const memberUids = (listDoc.fields?.memberUids?.arrayValue?.values ?? [])
    .map((v) => v.stringValue)
    .filter((v): v is string => Boolean(v));

  const allMembers = Array.from(new Set([ownerUid, ...memberUids].filter((v): v is string => Boolean(v))));
  if (!allMembers.includes(actorUid)) {
    throw new Error('Forbidden: not a member of this list');
  }

  const recipients = allMembers.filter((uid) => uid !== actorUid);
  if (recipients.length === 0) return { sent: 0 };

  const verb =
    action === 'completed'
      ? 'completed'
      : action === 'reopened'
        ? 'reopened'
        : action === 'added'
          ? 'added'
          : 'updated';

  let sent = 0;
  for (const uid of recipients) {
    sent += await sendFcmToUser(accessToken, projectId, uid, {
      title: listTitle,
      body: `${actorName} ${verb}: ${text}`,
      taskId: itemId,
      listId,
      url: '/',
    });
  }
  return { sent };
}

export interface WorkerIcalTask {
  id: string;
  text: string;
  dueDate: string;
  notes?: string;
  priority?: string | null;
  important?: boolean;
  reminderAtMs?: number | null;
}

function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

function formatUtcTimestamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
  );
}

function nextYmdDay(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + 1));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${dt.getUTCFullYear()}${pad(dt.getUTCMonth() + 1)}${pad(dt.getUTCDate())}`;
}

export function buildWorkerIcsCalendar(tasks: WorkerIcalTask[], nowMs = Date.now()): string {
  const dtStamp = formatUtcTimestamp(nowMs);
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//ToDo PWA//Live Feed//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:To Do Tasks',
  ];

  for (const task of tasks) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(task.dueDate)) continue;
    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${escapeIcsText(task.id)}@todo-pwa`);
    lines.push(`DTSTAMP:${dtStamp}`);
    if (typeof task.reminderAtMs === 'number' && Number.isFinite(task.reminderAtMs)) {
      lines.push(`DTSTART:${formatUtcTimestamp(task.reminderAtMs)}`);
      lines.push(`DTEND:${formatUtcTimestamp(task.reminderAtMs + 30 * 60 * 1000)}`);
    } else {
      const compact = task.dueDate.replace(/-/g, '');
      lines.push(`DTSTART;VALUE=DATE:${compact}`);
      lines.push(`DTEND;VALUE=DATE:${nextYmdDay(task.dueDate)}`);
    }
    lines.push(`SUMMARY:${escapeIcsText(task.text || 'Untitled task')}`);
    if (task.notes) {
      lines.push(`DESCRIPTION:${escapeIcsText(task.notes)}`);
    }
    const prio =
      task.priority === 'p1'
        ? 1
        : task.priority === 'p2'
          ? 3
          : task.priority === 'p3'
            ? 5
            : task.important
              ? 2
              : 0;
    if (prio > 0) {
      lines.push(`PRIORITY:${prio}`);
    }
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return `${lines.join('\r\n')}\r\n`;
}

export async function handleIcalFeedRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const token = (url.searchParams.get('token') || '').trim();
  if (!/^[a-zA-Z0-9_-]{16,128}$/.test(token)) {
    return new Response('Invalid feed token', { status: 400, headers: CORS_HEADERS });
  }

  const accessToken = await getGoogleAccessToken(env);
  const projectId = env.FIREBASE_PROJECT_ID;

  // 1. Resolve token -> ownerUid
  const feedDocUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/icalFeeds/${encodeURIComponent(token)}`;
  const feedRes = await fetch(feedDocUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (feedRes.status === 404) {
    return new Response('Calendar feed not found', { status: 404, headers: CORS_HEADERS });
  }
  if (!feedRes.ok) {
    return new Response('Failed to resolve calendar feed', { status: 502, headers: CORS_HEADERS });
  }
  const feedDoc = (await feedRes.json()) as FirestoreDocument;
  const ownerUid = feedDoc.fields?.ownerUid?.stringValue;
  if (!ownerUid) {
    return new Response('Calendar feed not found', { status: 404, headers: CORS_HEADERS });
  }

  // 2. Query owner's tasks via collectionGroup 'items'
  const queryUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents:runQuery`;
  const queryRes = await fetch(queryUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'items', allDescendants: true }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'ownerUid' },
            op: 'EQUAL',
            value: { stringValue: ownerUid },
          },
        },
        limit: 500,
      },
    }),
  });
  if (!queryRes.ok) {
    return new Response('Failed to load tasks for calendar feed', { status: 502, headers: CORS_HEADERS });
  }

  const rows = (await queryRes.json()) as FirestoreRunQueryRow[];
  const tasks: WorkerIcalTask[] = [];
  for (const row of rows) {
    const doc = row.document;
    if (!doc?.fields) continue;
    const f = doc.fields;
    if (f.done?.booleanValue === true) continue;
    if (getNumericField(f, 'deletedAtMs') !== null) continue;
    const dueDate = f.dueDate?.stringValue;
    if (!dueDate) continue;
    const id = doc.name.split('/').pop() || `${tasks.length}`;
    tasks.push({
      id,
      text: f.text?.stringValue || 'Untitled task',
      dueDate,
      notes: f.notes?.stringValue || undefined,
      priority: f.priority?.stringValue || null,
      important: f.important?.booleanValue === true,
      reminderAtMs: getNumericField(f, 'reminderAtMs'),
    });
  }

  const ics = buildWorkerIcsCalendar(tasks);
  return new Response(ics, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'inline; filename="todo-tasks.ics"',
      'Cache-Control': 'no-cache, max-age=300',
    },
  });
}

export async function processDailyDueNotifications(
  env: Env,
  nowMs?: number
): Promise<void> {
  const clock = () => nowMs ?? Date.now();

  const accessToken = await getGoogleAccessToken(env);
  const projectId = env.FIREBASE_PROJECT_ID;

  const base =
    `https://firestore.googleapis.com/v1/projects/${projectId}` +
    '/databases/(default)/documents';

  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
  };

  // Find accounts that have enabled daily notifications.
  const settingsRes = await fetch(`${base}:runQuery`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      structuredQuery: {
        from: [
          {
            collectionId: 'private',
            allDescendants: true,
          },
        ],
        where: {
          fieldFilter: {
            field: {
              fieldPath: 'dailyDueNotifications',
            },
            op: 'EQUAL',
            value: {
              booleanValue: true,
            },
          },
        },
      },
    }),
  });

  if (!settingsRes.ok) {
    throw new Error(
      `DAILY_SETTINGS_LOOKUP_${settingsRes.status}`
    );
  }

  const rows =
    (await settingsRes.json()) as FirestoreRunQueryRow[];

  for (const row of rows) {
    const settings = row.document;
    if (!settings) continue;

    const match = settings.name.match(
      /\/users\/([^/]+)\/private\/settings$/
    );

    if (!match) continue;

    const uid = match[1];
    const fields = settings.fields ?? {};

    const time =
      fields.dailyDueNotificationTime?.stringValue ??
      '09:00';

    const timeZone =
      fields.dailyDueNotificationTimeZone?.stringValue ??
      '';

    const dueWindow = getDailyDueWindow(
      clock(),
      time,
      timeZone
    );

    if (!dueWindow) continue;

    try {
      const date = dueWindow.date;
      const markerId = date;

      const markerCollectionUrl = `${base}/users/${uid}/private/settings/daily-reminders`;

      const markerUrl = `${markerCollectionUrl}/${markerId}`;

      const markerRes = await fetch(
        markerUrl,
        { headers }
      );

      let existing: FirestoreDocument | null = null;

      if (markerRes.ok) {
        existing =
          (await markerRes.json()) as FirestoreDocument;
      } else if (markerRes.status !== 404) {
        throw new Error(
          `DAILY_MARKER_LOOKUP_${markerRes.status}`
        );
      }

      const existingFields = existing?.fields ?? {};

      const status =
        existingFields.status?.stringValue;

      if (status === 'done' || status === 'skipped') {
        continue;
      }

      const claimExpiresAtMs =
        getNumericField(existingFields, 'claimExpiresAtMs');

      if (
        status === 'claimed' &&
        claimExpiresAtMs !== null &&
        claimExpiresAtMs > clock()
      ) {
        continue;
      }

      const nextRetryAtMs =
        getNumericField(existingFields, 'nextRetryAtMs');

      if (
        nextRetryAtMs !== null &&
        nextRetryAtMs > clock()
      ) {
        continue;
      }

      const attempts =
        getNumericField(existingFields, 'attempts') ?? 0;

      if (attempts >= REMINDER_MAX_RETRY_ATTEMPTS) {
        continue;
      }

      if (clock() >= dueWindow.expiresAtMs) {
        continue;
      }

      const claimFields: Record<
        string,
        FirestoreFieldValue
      > = {
        status: { stringValue: 'claimed' },

        claimExpiresAtMs: {
          integerValue: String(clock() + REMINDER_LEASE_MS),
        },
      };

      // Claim the daily notification atomically.
      const claimRes = existing
        ? await patchDocumentFields(
            accessToken,
            existing.name,
            claimFields,
            existing.updateTime
          )
        : await fetch(
            `${markerCollectionUrl}?documentId=${markerId}`,
            {
              method: 'POST',
              headers,
              body: JSON.stringify({
                fields: claimFields,
              }),
            }
          );

      if (!claimRes.ok) continue;

      const claimed =
        (await claimRes.json()) as FirestoreDocument;

      const deliveredIds = new Set(
        getStringArrayField(
          existingFields,
          'deliveredTokenIds'
        )
      );

      let retryReason: string | null = null;

      try {
        const hasDueTasks = await hasTasksDueToday(
          accessToken,
          projectId,
          uid,
          date,
          getStringArrayField(fields, 'mutedListIds')
        );

        if (hasDueTasks) {
          const tokensRes = await fetch(
            `${base}/users/${uid}/fcmTokens?pageSize=1000`,
            { headers }
          );

          if (!tokensRes.ok) {
            throw new Error(
              `DAILY_TOKEN_LOOKUP_${tokensRes.status}`
            );
          }

          const tokensData =
            (await tokensRes.json()) as {
              documents?: FirestoreDocument[];
            };

          for (const tokenDoc of tokensData.documents ?? []) {
            const tokenId =
              tokenDoc.name.split('/').pop() ??
              tokenDoc.name;

            const token =
              tokenDoc.fields?.token?.stringValue;

            if (!token || deliveredIds.has(tokenId)) {
              continue;
            }

            const ttlSeconds = Math.floor(
              (dueWindow.expiresAtMs - clock()) / 1000
            );

            if (ttlSeconds <= 0) {
              retryReason = 'DAILY_NOTIFICATION_EXPIRED';
              break;
            }

            try {
              const fcmRes = await fetch(
                `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`,
                {
                  method: 'POST',
                  headers,
                  body: JSON.stringify({
                    message: {
                      token,

                      data: {
                        title: 'ToDo',
                        body: 'You have tasks due today',
                        kind: 'daily-due',
                        date,
                        expiresAtMs: String(
                          dueWindow.expiresAtMs
                        ),
                        url: '/tasks/my-day',
                      },

                      webpush: {
                        headers: {
                          Urgency: 'normal',
                          TTL: String(ttlSeconds),
                        },
                      },
                    },
                  }),
                }
              );

              if (fcmRes.ok) {
                deliveredIds.add(tokenId);
                continue;
              }

              const errorText = await fcmRes.text();

              if (
                isPermanentInvalidTokenError(
                  fcmRes.status,
                  errorText
                )
              ) {
                await fetch(
                  `https://firestore.googleapis.com/v1/${tokenDoc.name}`,
                  {
                    method: 'DELETE',
                    headers,
                  }
                );
              } else {
                retryReason =
                  `DAILY_FCM_HTTP_${fcmRes.status}`;
              }
            } catch {
              retryReason = 'DAILY_FCM_NETWORK_ERROR';
            }
          }
        }
      } catch {
        retryReason = 'DAILY_LOOKUP_FAILED';
      }

      const nextAttempts = attempts + 1;

      const expired =
        clock() >= dueWindow.expiresAtMs;

      const shouldRetry =
        retryReason !== null &&
        !expired &&
        nextAttempts < REMINDER_MAX_RETRY_ATTEMPTS;

      const finalStatus = shouldRetry
        ? 'retry'
        : retryReason
          ? 'skipped'
          : 'done';

      const finalRes = await patchDocumentFields(
        accessToken,
        claimed.name,
        {
          status: {
            stringValue: finalStatus,
          },

          attempts: {
            integerValue: String(nextAttempts),
          },

          deliveredTokenIds:
            toFirestoreStringArray(
              Array.from(deliveredIds)
            ),

          claimExpiresAtMs: {
            nullValue: null,
          },

          nextRetryAtMs: shouldRetry
            ? {
                integerValue: String(
                  Math.min(
                    clock() +
                      computeRetryBackoffMs(nextAttempts),
                    dueWindow.expiresAtMs
                  )
                ),
              }
            : { nullValue: null },

          lastError: retryReason
            ? { stringValue: retryReason }
            : { nullValue: null },
        },
        claimed.updateTime
      );

      logReminderEvent({
        event: 'daily_due_notification_processed',
        status: finalRes.ok
          ? finalStatus
          : 'UPDATE_FAILED',
        date,
        deliveredDevices: deliveredIds.size,
        attempts: nextAttempts,
      });
    } catch {
      logReminderEvent({
        event: 'daily_due_notification_failed',
      });
    }
  }
}

export default {
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(processDueReminders(env));
    ctx.waitUntil(processDailyDueNotifications(env));
  },
  async fetch(request: Request, env: Env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    const url = new URL(request.url);
    if (url.pathname === '/run') {
      if (request.method !== 'POST') {
        return Response.json(
          { error: 'Method Not Allowed' },
          { status: 405, headers: { ...CORS_HEADERS, Allow: 'POST, OPTIONS' } }
        );
      }
      if (!(await isAuthorizedManualRun(request, env))) {
        return Response.json(
          { error: 'Unauthorized' },
          { status: 401, headers: CORS_HEADERS }
        );
      }
      try {
        const result = await processDueReminders(env);
        return Response.json(result, { headers: CORS_HEADERS });
      } catch {
        return Response.json(
          { error: 'Failed to process reminders' },
          { status: 500, headers: CORS_HEADERS }
        );
      }
    }
    if (url.pathname === '/notify-share' && request.method === 'POST') {
      try {
        const authHeader = request.headers.get('Authorization') || '';
        const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        if (!idToken) {
          return Response.json({ error: 'Missing Bearer token' }, { status: 401, headers: CORS_HEADERS });
        }
        const actor = await verifyFirebaseIdToken(idToken, env.FIREBASE_PROJECT_ID);
        const body = (await request.json()) as {
          listId?: string;
          itemId?: string;
          action?: string;
          text?: string;
        };
        const result = await notifyShareActivity(env, actor.uid, actor.name, body);
        return Response.json(result, { headers: CORS_HEADERS });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const status = msg.startsWith('Forbidden') ? 403 : 400;
        return Response.json({ error: msg }, { status, headers: CORS_HEADERS });
      }
    }
    if (url.pathname === '/ical' && (request.method === 'GET' || request.method === 'HEAD')) {
      try {
        const res = await handleIcalFeedRequest(request, env);
        if (request.method === 'HEAD') {
          return new Response(null, { status: res.status, headers: res.headers });
        }
        return res;
      } catch {
        return new Response('Failed to generate calendar feed', { status: 500, headers: CORS_HEADERS });
      }
    }
    return new Response('todo-reminder-cron worker is running', { headers: CORS_HEADERS });
  },
};
