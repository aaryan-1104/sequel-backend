import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import express from "express";

const { mockUserStore, mockAdminAuth, mockPurgeUserAccount } = vi.hoisted(() => ({
  mockUserStore: {} as Record<string, any>,
  mockAdminAuth: {
    verifyIdToken: vi.fn(),
    getUserByEmail: vi.fn(),
  },
  mockPurgeUserAccount: vi.fn(async (userId: string) => {
    delete mockUserStore[userId];
  }),
}));

vi.mock("../config/firebase.js", () => ({
  adminAuth: mockAdminAuth,
  adminDb: null,
}));

vi.mock("../services/db.js", () => ({
  findUserByUsernameOrEmail: vi.fn(async (identifier: string) => {
    const key = identifier.trim().toLowerCase();
    return Object.values(mockUserStore).find(
      (u) => u.username.toLowerCase() === key || (u.email && u.email.toLowerCase() === key)
    ) || null;
  }),
  findUserById: vi.fn(async (id: string) => mockUserStore[id] || null),
  saveUser: vi.fn(async (u: any) => {
    mockUserStore[u.id] = u;
  }),
  createSession: vi.fn(async () => {}),
  deleteSession: vi.fn(async () => {}),
  getUserIdByToken: vi.fn(async () => null),
  getUserData: vi.fn(async () => ({ settings: { onboardingCompleted: true } })),
  getDeltaSyncData: vi.fn(async () => ({})),
  getPaginatedLibrary: vi.fn(async () => ({ items: [] })),
  mergeUserData: vi.fn(async () => {}),
  saveUserData: vi.fn(async () => {}),
  saveUserCustomLists: vi.fn(async () => {}),
  deleteUserCustomList: vi.fn(async () => {}),
  saveUserSettingsAndCollections: vi.fn(async () => {}),
  saveUserItem: vi.fn(async () => {}),
  deleteUserItem: vi.fn(async () => {}),
  saveUserDiaryEntry: vi.fn(async () => {}),
  deleteUserDiaryEntry: vi.fn(async () => {}),
  softDeleteAllUserData: vi.fn(async () => {}),
  purgeUserAccount: mockPurgeUserAccount,
}));

import authRouter, { hashPassword } from "../routes/auth.js";

function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRouter);
  return app;
}

describe("Auth Email Verification Enforcement (CHR-14)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const k of Object.keys(mockUserStore)) {
      delete mockUserStore[k];
    }
  });

  it("does not issue a session JWT on /register when Firebase Admin is active", async () => {
    const app = createTestApp();
    const res = await request(app).post("/api/auth/register").send({
      username: "tester2026",
      email: "tester2026@gmail.com",
      password: "Password123!",
    });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.requiresVerification).toBe(true);
    expect(res.body.token).toBeUndefined();
  });

  it("blocks username login with 403 when Firebase email is unverified", async () => {
    const { salt, hash } = await hashPassword("Password123!");
    mockUserStore["user-1"] = {
      id: "user-1",
      username: "tester2026",
      email: "tester2026@gmail.com",
      salt,
      hash,
      avatar: "🍿",
      bio: "",
      genres: "",
      createdAt: new Date().toISOString(),
    };
    mockAdminAuth.getUserByEmail.mockResolvedValue({ emailVerified: false });

    const app = createTestApp();
    const res = await request(app).post("/api/auth/login").send({
      username: "tester2026",
      password: "Password123!",
    });

    expect(res.status).toBe(403);
    expect(res.body.requiresVerification).toBe(true);
    expect(res.body.email).toBe("tester2026@gmail.com");
    expect(res.body.token).toBeUndefined();
  });

  it("blocks idToken login with 403 when decoded.email_verified is false", async () => {
    const { salt, hash } = await hashPassword("Password123!");
    mockUserStore["user-1"] = {
      id: "user-1",
      username: "tester2026",
      email: "tester2026@gmail.com",
      salt,
      hash,
      avatar: "🍿",
      bio: "",
      genres: "",
      createdAt: new Date().toISOString(),
    };
    mockAdminAuth.verifyIdToken.mockResolvedValue({
      uid: "fb-1",
      email: "tester2026@gmail.com",
      email_verified: false,
    });

    const app = createTestApp();
    const res = await request(app).post("/api/auth/login").send({
      username: "tester2026@gmail.com",
      password: "Password123!",
      idToken: "fake-id-token",
    });

    expect(res.status).toBe(403);
    expect(res.body.requiresVerification).toBe(true);
    expect(res.body.token).toBeUndefined();
  });

  it("allows username login when Firebase email is verified", async () => {
    const { salt, hash } = await hashPassword("Password123!");
    mockUserStore["user-1"] = {
      id: "user-1",
      username: "tester2026",
      email: "tester2026@gmail.com",
      salt,
      hash,
      avatar: "🍿",
      bio: "",
      genres: "",
      createdAt: new Date().toISOString(),
    };
    mockAdminAuth.getUserByEmail.mockResolvedValue({ emailVerified: true });

    const app = createTestApp();
    const res = await request(app).post("/api/auth/login").send({
      username: "tester2026",
      password: "Password123!",
    });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(typeof res.body.token).toBe("string");
  });

  it("treats DB user missing in Firebase Auth as deleted and purges stale data on login", async () => {
    const { salt, hash } = await hashPassword("Password123!");
    mockUserStore["user-1"] = {
      id: "user-1",
      username: "tester2026",
      email: "tester2026@gmail.com",
      salt,
      hash,
      avatar: "🍿",
      bio: "",
      genres: "",
      createdAt: new Date().toISOString(),
    };
    mockAdminAuth.getUserByEmail.mockRejectedValue({ code: "auth/user-not-found" });

    const app = createTestApp();
    const res = await request(app).post("/api/auth/login").send({
      username: "tester2026",
      password: "Password123!",
    });

    expect(res.status).toBe(401);
    expect(mockPurgeUserAccount).toHaveBeenCalledWith("user-1");
    expect(mockUserStore["user-1"]).toBeUndefined();
  });

  it("purges stale DB user and data when re-registering an email deleted from Firebase", async () => {
    const { salt, hash } = await hashPassword("OldPass123!");
    mockUserStore["old-user-1"] = {
      id: "old-user-1",
      username: "tester2026",
      email: "tester2026@gmail.com",
      salt,
      hash,
      avatar: "🍿",
      bio: "",
      genres: "",
      createdAt: new Date().toISOString(),
    };
    mockAdminAuth.getUserByEmail.mockResolvedValue({
      uid: "new-fb-uid",
      emailVerified: false,
    });

    const app = createTestApp();
    const res = await request(app).post("/api/auth/register").send({
      username: "tester2026",
      email: "tester2026@gmail.com",
      password: "NewPassword123!",
      firebaseUid: "new-fb-uid",
    });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.isNewUser).toBe(true);
    expect(res.body.user.id).toBe("new-fb-uid");
    expect(mockPurgeUserAccount).toHaveBeenCalledWith("old-user-1");
    expect(mockUserStore["old-user-1"]).toBeUndefined();
    expect(mockUserStore["new-fb-uid"]).toBeDefined();
  });
});
