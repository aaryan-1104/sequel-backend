import { Router } from "express";
import { getUserIdByToken } from "../services/db.js";
import {
  getVapidPublicKey,
  savePushSubscription,
  saveFcmToken,
  removePushSubscription,
  sendPushToUser,
  sendFcmNotification,
  dispatchDailyReleaseRadar,
} from "../services/pushService.js";

const router = Router();

/**
 * GET /api/notifications/vapid-public-key
 * Returns the VAPID public key needed for the browser pushManager subscription
 */
router.get("/vapid-public-key", (req, res) => {
  try {
    const publicKey = getVapidPublicKey();
    return res.json({ success: true, publicKey });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || "Failed to get VAPID key" });
  }
});

/**
 * POST /api/notifications/subscribe
 * Registers or updates a device push subscription
 */
router.post("/subscribe", async (req, res) => {
  const { token, subscription, type, deviceInfo } = req.body;

  if (!subscription || !subscription.endpoint) {
    return res.status(400).json({ success: false, error: "Missing subscription endpoint" });
  }

  let userId: string | null = null;
  if (token) {
    userId = await getUserIdByToken(token);
  }

  // Allow anonymous / guest device registration with a fallback identifier
  const resolvedUserId: string =
    userId || req.body.userId || "guest-" + Buffer.from(subscription.endpoint).toString("base64").slice(0, 16);

  const p256dh = subscription.keys?.p256dh || null;
  const auth = subscription.keys?.auth || null;

  const success = await savePushSubscription({
    userId: resolvedUserId,
    type: type || "web",
    endpoint: subscription.endpoint,
    p256dh,
    auth,
    deviceInfo: deviceInfo || req.headers["user-agent"] || undefined,
  });

  if (success) {
    return res.json({ success: true, message: "Push subscription saved successfully" });
  } else {
    return res.status(500).json({ success: false, error: "Failed to save push subscription" });
  }
});

/**
 * POST /api/notifications/register-fcm
 * Registers or updates a device FCM registration token
 */
router.post("/register-fcm", async (req, res) => {
  const { token, fcmToken, deviceInfo } = req.body;

  if (!fcmToken) {
    return res.status(400).json({ success: false, error: "Missing fcmToken" });
  }

  let userId: string | null = null;
  if (token) {
    userId = await getUserIdByToken(token);
  }

  const resolvedUserId: string =
    userId || req.body.userId || "guest-" + Buffer.from(fcmToken).toString("base64").slice(0, 16);

  const success = await saveFcmToken({
    userId: resolvedUserId,
    fcmToken,
    deviceInfo: deviceInfo || req.headers["user-agent"] || undefined,
  });

  if (success) {
    return res.json({ success: true, message: "FCM token registered successfully" });
  } else {
    return res.status(500).json({ success: false, error: "Failed to save FCM token" });
  }
});

/**
 * POST /api/notifications/unsubscribe
 * Removes a device push subscription
 */
router.post("/unsubscribe", async (req, res) => {
  const { endpoint } = req.body;

  if (!endpoint) {
    return res.status(400).json({ success: false, error: "Missing subscription endpoint" });
  }

  const success = await removePushSubscription(endpoint);
  return res.json({ success });
});

/**
 * POST /api/notifications/test-push
 * Sends a real test notification to the user's registered devices (FCM or Web Push)
 */
router.post("/test-push", async (req, res) => {
  const { token, endpoint, fcmToken } = req.body;

  let userId: string | null = null;
  if (token) {
    userId = await getUserIdByToken(token);
  }

  if (!userId && endpoint) {
    userId = "guest-" + Buffer.from(endpoint).toString("base64").slice(0, 16);
  } else if (!userId && fcmToken) {
    userId = "guest-" + Buffer.from(fcmToken).toString("base64").slice(0, 16);
  }

  const testPayload = {
    title: "Chronicle Release Radar",
    body: "Test notification delivered! You will receive morning alerts when episodes air.",
    icon: "/icon.svg",
    badge: "/icon.svg",
    data: {
      url: "/#dashboard",
      type: "test",
      timestamp: new Date().toISOString(),
    },
    tag: "test-alert",
    renotify: true,
  };

  // Direct FCM token test push if provided
  if (fcmToken) {
    const directRes = await sendFcmNotification(fcmToken, testPayload);
    if (directRes.success) {
      return res.json({ success: true, sent: 1, failed: 0, method: "fcm" });
    }
  }

  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication or valid endpoint/fcmToken required" });
  }

  const result = await sendPushToUser(userId, testPayload);
  return res.json({
    success: result.sent > 0,
    sent: result.sent,
    failed: result.failed,
  });
});

/**
 * GET / POST /api/notifications/dispatch-daily-cron
 * Scheduled trigger that finds releases (stored dates + live TVMaze) for all subscribed users and pushes alerts
 */
router.all("/dispatch-daily-cron", async (req, res) => {
  const cronSecret = process.env.CRON_SECRET || process.env.ADMIN_SECRET;
  const authHeader = req.headers.authorization;

  if (!cronSecret && process.env.NODE_ENV === "production") {
    return res.status(503).json({ success: false, error: "CRON_SECRET is not configured" });
  }
  if (cronSecret && (!authHeader || authHeader !== `Bearer ${cronSecret}`)) {
    return res.status(401).json({ success: false, error: "Unauthorized cron execution" });
  }

  const targetDateIso = (req.body?.date || req.query?.date) as string | undefined;
  const result = await dispatchDailyReleaseRadar(targetDateIso);

  return res.json({
    success: true,
    usersChecked: result.usersChecked,
    notificationsSent: result.notificationsSent,
  });
});

export default router;
