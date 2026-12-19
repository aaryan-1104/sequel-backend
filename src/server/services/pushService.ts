import webpush from "web-push";
import { db } from "../db/index.js";
import { userPushSubscriptions, mediaItems, userLibrary, canonicalMedia } from "../db/schema.js";
import { eq, and, inArray, ne } from "drizzle-orm";
import crypto from "crypto";
import { adminMessaging } from "../config/firebase.js";

export interface PushPayload {
  title: string;
  body: string;
  icon?: string;
  badge?: string;
  data?: Record<string, any>;
  tag?: string;
  renotify?: boolean;
}

let vapidKeys = {
  publicKey: process.env.VAPID_PUBLIC_KEY || "",
  privateKey: process.env.VAPID_PRIVATE_KEY || "",
};

const vapidSubject = process.env.VAPID_SUBJECT || "mailto:support@chronicle.app";

// Auto-generate keys in development if not supplied
if (!vapidKeys.publicKey || !vapidKeys.privateKey) {
  const generated = webpush.generateVAPIDKeys();
  vapidKeys = {
    publicKey: generated.publicKey,
    privateKey: generated.privateKey,
  };
  console.log("[pushService] VAPID keys auto-generated for current session.");
}

// Configure webpush client
try {
  webpush.setVapidDetails(vapidSubject, vapidKeys.publicKey, vapidKeys.privateKey);
} catch (err) {
  console.warn("[pushService] Failed to set initial VAPID details:", err);
}

export function getVapidPublicKey(): string {
  return vapidKeys.publicKey;
}

export async function savePushSubscription(data: {
  userId: string;
  type?: string;
  endpoint: string;
  p256dh?: string;
  auth?: string;
  deviceInfo?: string;
}): Promise<boolean> {
  if (!db || !data.userId || !data.endpoint) return false;

  const now = new Date().toISOString();
  const subId = crypto.randomUUID();

  try {
    const existing = await db
      .select()
      .from(userPushSubscriptions)
      .where(eq(userPushSubscriptions.endpoint, data.endpoint));

    if (existing.length > 0) {
      await db
        .update(userPushSubscriptions)
        .set({
          userId: data.userId,
          type: data.type || "web",
          p256dh: data.p256dh || null,
          auth: data.auth || null,
          deviceInfo: data.deviceInfo || null,
          updatedAt: now,
        })
        .where(eq(userPushSubscriptions.endpoint, data.endpoint));
    } else {
      await db.insert(userPushSubscriptions).values({
        id: subId,
        userId: data.userId,
        type: data.type || "web",
        endpoint: data.endpoint,
        p256dh: data.p256dh || null,
        auth: data.auth || null,
        deviceInfo: data.deviceInfo || null,
        createdAt: now,
        updatedAt: now,
      });
    }
    return true;
  } catch (err) {
    console.error("[pushService] Failed to save push subscription:", err);
    return false;
  }
}

export async function removePushSubscription(endpoint: string): Promise<boolean> {
  if (!db || !endpoint) return false;
  try {
    await db.delete(userPushSubscriptions).where(eq(userPushSubscriptions.endpoint, endpoint));
    return true;
  } catch (err) {
    console.error("[pushService] Failed to remove push subscription:", err);
    return false;
  }
}

export async function sendFcmNotification(
  fcmToken: string,
  payload: PushPayload
): Promise<{ success: boolean; isExpired?: boolean; error?: string }> {
  if (!adminMessaging) {
    return { success: false, error: "Firebase Admin Messaging not initialized" };
  }
  if (!fcmToken) {
    return { success: false, error: "Missing FCM token" };
  }

  const message = {
    token: fcmToken,
    notification: {
      title: payload.title,
      body: payload.body,
      imageUrl: payload.icon || undefined,
    },
    data: {
      title: payload.title,
      body: payload.body,
      url: payload.data?.url || "/",
      tag: payload.tag || "chronicle-release-alert",
      ...(payload.data ? Object.fromEntries(Object.entries(payload.data).map(([k, v]) => [k, String(v)])) : {}),
    },
    webpush: {
      notification: {
        title: payload.title,
        body: payload.body,
        icon: payload.icon || "/icon.svg",
        badge: payload.badge || "/icon.svg",
        tag: payload.tag || "chronicle-release-alert",
        renotify: payload.renotify !== undefined ? payload.renotify : true,
      },
      fcmOptions: {
        link: payload.data?.url || "/",
      },
    },
    android: {
      priority: "high" as const,
      notification: {
        channelId: "release_radar",
        icon: "ic_notification",
        color: "#F59E0B",
      },
    },
    apns: {
      payload: {
        aps: {
          sound: "default",
          badge: 1,
        },
      },
    },
  };

  try {
    const response = await adminMessaging.send(message);
    console.log("[pushService] FCM v1 notification sent successfully:", response);
    return { success: true };
  } catch (err: any) {
    const errCode = err?.code || "";
    console.warn("[pushService] FCM v1 send error:", errCode, err?.message);
    if (
      errCode === "messaging/registration-token-not-registered" ||
      errCode === "messaging/invalid-registration-token"
    ) {
      if (db) {
        await db.delete(userPushSubscriptions).where(eq(userPushSubscriptions.endpoint, fcmToken)).catch(() => {});
      }
      return { success: false, isExpired: true, error: "FCM token unregistered" };
    }
    return { success: false, error: err?.message || String(err) };
  }
}

export async function saveFcmToken(data: {
  userId: string;
  fcmToken: string;
  deviceInfo?: string;
}): Promise<boolean> {
  return savePushSubscription({
    userId: data.userId,
    type: "fcm",
    endpoint: data.fcmToken,
    deviceInfo: data.deviceInfo,
  });
}

export async function sendWebPush(
  sub: { endpoint: string; p256dh?: string | null; auth?: string | null },
  payload: PushPayload
): Promise<{ success: boolean; isExpired?: boolean; error?: string }> {
  if (!sub.endpoint) return { success: false, error: "Missing endpoint" };

  const pushSubscription = {
    endpoint: sub.endpoint,
    keys: {
      p256dh: sub.p256dh || "",
      auth: sub.auth || "",
    },
  };

  try {
    await webpush.sendNotification(pushSubscription, JSON.stringify(payload));
    return { success: true };
  } catch (err: any) {
    const statusCode = err?.statusCode;
    if (statusCode === 404 || statusCode === 410) {
      // Subscription has expired or unsubscribed
      if (db) {
        await db.delete(userPushSubscriptions).where(eq(userPushSubscriptions.endpoint, sub.endpoint)).catch(() => {});
      }
      return { success: false, isExpired: true, error: "Subscription expired" };
    }
    return { success: false, error: err?.message || String(err) };
  }
}

export async function sendPushToUser(
  userId: string,
  payload: PushPayload
): Promise<{ sent: number; failed: number }> {
  if (!db || !userId) return { sent: 0, failed: 0 };

  try {
    const subs = await db
      .select()
      .from(userPushSubscriptions)
      .where(eq(userPushSubscriptions.userId, userId));

    let sent = 0;
    let failed = 0;

    for (const sub of subs) {
      let res: { success: boolean; isExpired?: boolean; error?: string };
      if (sub.type === "fcm") {
        res = await sendFcmNotification(sub.endpoint, payload);
      } else {
        res = await sendWebPush(sub, payload);
      }
      if (res.success) {
        sent++;
      } else {
        failed++;
      }
    }

    return { sent, failed };
  } catch (err) {
    console.error(`[pushService] Failed sending push to user ${userId}:`, err);
    return { sent: 0, failed: 0 };
  }
}

export interface ReleaseRadarCandidate {
  id: string;
  title: string;
  type: string;
  status: string;
  releaseDate?: string | null;
  tvSpecifics?: any;
  watchedEpisodes?: Record<string, boolean> | null;
}

export interface ReleaseRadarMatch {
  id: string;
  title: string;
  type: string;
  badge: string;
}

/**
 * Pure filter extracting today's matching releases across canonical and legacy library rows.
 */
export function filterReleaseRadarItems(
  userItems: ReleaseRadarCandidate[],
  dateStr: string
): ReleaseRadarMatch[] {
  const matches: ReleaseRadarMatch[] = [];
  const seenIds = new Set<string>();
  const activeStatuses = new Set(["backlog", "in-progress", "watchlist", "planning"]);

  for (const item of userItems) {
    if (!item || !item.id || seenIds.has(item.id)) continue;
    if (item.status === "abandoned" || item.status === "dropped" || item.status === "deleted") continue;

    const specifics = (item.tvSpecifics && typeof item.tvSpecifics === "object") ? item.tvSpecifics : {};
    const watchedMap = (item.watchedEpisodes || specifics.watchedEpisodes || {}) as Record<string, boolean>;
    const nextEp = specifics.nextEpisode || specifics.nextEpisodeToAir;
    const nextAirRaw: string | undefined =
      nextEp?.airDate || specifics.nextEpisodeAirDate || specifics.nextAirDate;
    const nextAir = typeof nextAirRaw === "string" && /^\d{4}-\d{2}-\d{2}/.test(nextAirRaw)
      ? nextAirRaw.slice(0, 10)
      : null;

    if (item.type === "tv" && nextAir === dateStr) {
      const sNum = nextEp?.seasonNumber;
      const eNum = nextEp?.episodeNumber;
      if (sNum && eNum) {
        const epKey = `S${sNum}E${eNum}`;
        if (watchedMap[epKey]) continue;
        if (item.status === "completed") {
          const totalS = specifics.totalSeasons || 1;
          const curS = specifics.currentSeason;
          const cutoff = curS ? Math.min(totalS, curS) : totalS;
          if (sNum <= cutoff) continue;
        }
      } else if (item.status === "completed") {
        continue;
      }

      seenIds.add(item.id);
      const formattedEp =
        sNum && eNum
          ? `S${String(sNum).padStart(2, "0")}E${String(eNum).padStart(2, "0")}`
          : null;
      matches.push({
        id: item.id,
        title: item.title,
        type: item.type,
        badge: specifics.nextEpisodeBadge || formattedEp || "New Episode",
      });
      continue;
    }

    if (!activeStatuses.has(item.status)) continue;

    const relDate =
      typeof item.releaseDate === "string" && /^\d{4}-\d{2}-\d{2}/.test(item.releaseDate)
        ? item.releaseDate.slice(0, 10)
        : null;

    if (relDate === dateStr) {
      seenIds.add(item.id);
      matches.push({
        id: item.id,
        title: item.title,
        type: item.type,
        badge: item.type === "tv" ? "Series Premiere" : item.type === "book" ? "Book Release" : "Digital Premiere",
      });
    }
  }

  return matches;
}

interface TvMazeEpisodeEntry {
  showName: string;
  season?: number;
  number?: number;
}

function normalizeTitleForSchedule(title: string): string {
  return String(title || '')
    .toLowerCase()
    .replace(/\(\d{4}\)/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

async function fetchTvMazeScheduleForDate(dateStr: string): Promise<Map<string, TvMazeEpisodeEntry>> {
  const byTitle = new Map<string, TvMazeEpisodeEntry>();
  const fetchFeed = async (url: string): Promise<any[]> => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) return data;
      }
    } catch (err) {
      console.warn(`[pushService] TVMaze schedule fetch failed (${url}):`, err);
    }
    return [];
  };

  const [webData, broadcastData] = await Promise.all([
    fetchFeed(`https://api.tvmaze.com/schedule/web?date=${dateStr}`),
    fetchFeed(`https://api.tvmaze.com/schedule?country=US&date=${dateStr}`),
  ]);

  for (const ep of [...webData, ...broadcastData]) {
    const showName = ep?._embedded?.show?.name || ep?.show?.name || '';
    const key = normalizeTitleForSchedule(showName);
    if (!key || byTitle.has(key)) continue;
    byTitle.set(key, {
      showName,
      season: typeof ep?.season === 'number' ? ep.season : undefined,
      number: typeof ep?.number === 'number' ? ep.number : undefined,
    });
  }

  return byTitle;
}

export async function dispatchDailyReleaseRadar(targetDateIso?: string): Promise<{
  usersChecked: number;
  notificationsSent: number;
}> {
  if (!db) return { usersChecked: 0, notificationsSent: 0 };

  const dateStr = targetDateIso || new Date().toISOString().slice(0, 10);

  try {
    // 1. Get distinct user IDs with active push subscriptions
    const activeSubs = await db.select().from(userPushSubscriptions);
    const userIds = Array.from(new Set(activeSubs.map((s) => s.userId)));
    if (userIds.length === 0) return { usersChecked: 0, notificationsSent: 0 };

    // Fetch live TVMaze daily schedule once per cron run so shows without cached nextEpisodeAirDate still alert
    const liveTvMazeByTitle = await fetchTvMazeScheduleForDate(dateStr);

    let notificationsSent = 0;

    for (const userId of userIds) {
      // 2. Query canonical user_library joined with canonical_media + legacy media_items fallback
      const canonicalRows = await db
        .select({
          id: userLibrary.mediaId,
          title: canonicalMedia.title,
          type: canonicalMedia.type,
          status: userLibrary.status,
          releaseDate: canonicalMedia.releaseDate,
          tvSpecifics: userLibrary.tvSpecifics,
          watchedEpisodes: userLibrary.watchedEpisodes,
        })
        .from(userLibrary)
        .innerJoin(canonicalMedia, eq(userLibrary.mediaId, canonicalMedia.id))
        .where(and(eq(userLibrary.userId, userId), ne(userLibrary.status, "deleted")));

      const legacyRows = await db
        .select({
          id: mediaItems.id,
          title: mediaItems.title,
          type: mediaItems.type,
          status: mediaItems.status,
          releaseDate: mediaItems.releaseDate,
          tvSpecifics: mediaItems.tvSpecifics,
          watchedEpisodes: mediaItems.watchedEpisodes,
        })
        .from(mediaItems)
        .where(
          and(
            eq(mediaItems.userId, userId),
            ne(mediaItems.status, "deleted"),
            inArray(mediaItems.status, ["backlog", "in-progress", "completed", "watchlist", "planning"])
          )
        );

      // Canonical rows take precedence if both tables have the item
      const combinedItems: ReleaseRadarCandidate[] = [...canonicalRows, ...legacyRows];

      // 3. Find items releasing today (stored dates + live TVMaze schedule)
      const todayReleases = filterReleaseRadarItems(combinedItems, dateStr);
      const matchedIds = new Set(todayReleases.map((r) => r.id));

      for (const item of combinedItems) {
        if (!item || !item.id || matchedIds.has(item.id)) continue;
        if (item.type !== "tv") continue;
        if (item.status === "completed" || item.status === "abandoned" || item.status === "dropped" || item.status === "deleted") {
          continue;
        }
        const liveMatch = liveTvMazeByTitle.get(normalizeTitleForSchedule(item.title));
        if (!liveMatch) continue;

        const specifics = (item.tvSpecifics && typeof item.tvSpecifics === "object") ? item.tvSpecifics : {};
        const watchedMap = (item.watchedEpisodes || specifics.watchedEpisodes || {}) as Record<string, boolean>;
        if (liveMatch.season && liveMatch.number) {
          const epKey = `S${liveMatch.season}E${liveMatch.number}`;
          if (watchedMap[epKey]) continue;
        }
        const badge =
          liveMatch.season && liveMatch.number
            ? `S${String(liveMatch.season).padStart(2, "0")}E${String(liveMatch.number).padStart(2, "0")}`
            : "New Episode";

        matchedIds.add(item.id);
        todayReleases.push({
          id: item.id,
          title: item.title,
          type: item.type,
          badge,
        });
      }

      if (todayReleases.length === 0) continue;

      // 4. Construct rich notification payload
      let title = "Chronicle Release Radar";
      let body = "";
      let targetUrl = "/";
      let mediaId = "";

      if (todayReleases.length === 1) {
        const item = todayReleases[0];
        mediaId = item.id;
        title = `${item.title} (${item.badge})`;
        body = `Now available today on your watchlist!`;
        targetUrl = `/#detail-${item.type}-${item.id}`;
      } else {
        const titles = todayReleases.slice(0, 3).map((i) => i.title).join(", ");
        const extra = todayReleases.length > 3 ? ` +${todayReleases.length - 3} more` : "";
        title = `${todayReleases.length} New Releases Today`;
        body = `${titles}${extra} are available today in your watchlist.`;
        targetUrl = `/#dashboard`;
      }

      const res = await sendPushToUser(userId, {
        title,
        body,
        icon: "/icon.svg",
        badge: "/icon.svg",
        data: {
          url: targetUrl,
          mediaId,
          releaseDate: dateStr,
          totalDrops: todayReleases.length,
        },
        tag: `release-radar-${dateStr}`,
        renotify: true,
      });

      notificationsSent += res.sent;
    }

    return { usersChecked: userIds.length, notificationsSent };
  } catch (err) {
    console.error("[pushService] Error during dispatchDailyReleaseRadar:", err);
    return { usersChecked: 0, notificationsSent: 0 };
  }
}
