import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { HelixAccountSession } from "@shared/helix-account-session";
import { createManagedAiCheckoutRouter } from "../managed-ai-checkout";
import { ManagedAiCheckoutClaimError } from
  "../../services/helix-account/managed-ai-checkout-store";
import { ManagedAiCheckoutProofError } from
  "../../services/helix-account/managed-ai-checkout-proof";

const NOW = new Date("2026-10-10T12:00:00Z");
const requestId = "00000000-0000-4000-8000-000000000001";
const session = (profile: Record<string, unknown> = {}) => ({
  session_id: "session:test", status: "active",
  expires_at: "2026-10-17T12:00:00Z",
  profile: { profile_id: "profile:owner", auth_mode: "web_auth", ...profile },
}) as HelixAccountSession;
const post = (app: express.Express) => request(app)
  .post("/api/managed-ai/checkout")
  .set("Host", "casimirbot.com")
  .set("Origin", "http://casimirbot.com")
  .set("Sec-Fetch-Site", "same-origin")
  .set("Cookie", "helix_session=session%3Atest");
const reconcile = (app: express.Express) => request(app)
  .post("/api/managed-ai/checkout/reconcile")
  .set("Host", "casimirbot.com")
  .set("Origin", "http://casimirbot.com")
  .set("Sec-Fetch-Site", "same-origin")
  .set("Cookie", "helix_session=session%3Atest");
const manage = (app: express.Express) => request(app)
  .post("/api/managed-ai/checkout/manage")
  .set("Host", "casimirbot.com")
  .set("Origin", "http://casimirbot.com")
  .set("Sec-Fetch-Site", "same-origin")
  .set("Cookie", "helix_session=session%3Atest");
const fixture = (options: {
  enabled?: boolean;
  checkoutEnabled?: boolean;
  domainRuntime?: boolean;
  management?: boolean;
  lookup?: (sessionId: string | null | undefined) => Promise<HelixAccountSession | null>;
} = {}) => {
  const start = vi.fn(async () => ({
    sessionId: "cs_test_aiPlan123",
    hostedUrl: "https://checkout.stripe.com/c/pay/cs_test_aiPlan123",
    expiresAt: "2026-10-10T18:00:00.000Z",
  }));
  const reconcilePaidPeriod = vi.fn(async () => ({
    termId: "managed_ai:stripe_invoice:in_aiPaid123",
    state: "active", newlyIssued: true,
  }));
  const lookupSession = vi.fn(options.lookup ?? (async () => session()));
  const lookupTestSubscriptionForTerm = vi.fn(async () => ({
    customerId: "cus_aiOwner123", subscriptionId: "sub_aiOwner123",
  }));
  const listTestSubscriptionsForProfile = vi.fn(async () => ([{
    termId: "managed_ai:stripe_invoice:in_aiPaid123",
    subscriptionSuffix: "ner123",
    periodEndsAt: "2026-10-01T00:00:00.000Z",
  }]));
  const createCancellationPortal = vi.fn(async () => ({
    hostedUrl: "https://billing.stripe.com/p/session/test_owner123",
  }));
  const app = express();
  app.use(express.json());
  app.use("/api/managed-ai", createManagedAiCheckoutRouter({
    enabled: () => options.enabled ?? true, starter: { start },
    checkoutEnabled: () => options.checkoutEnabled ?? true,
    reconciler: { reconcilePaidPeriod },
    manager: options.management ? {
      lookupTestSubscriptionForTerm, listTestSubscriptionsForProfile,
      createCancellationPortal,
    } : undefined,
    privateTestOwnerProfileId: "profile:owner",
    isDomainRuntime: () => options.domainRuntime ?? true,
    lookupSession, now: () => NOW,
  }));
  return { app, start, reconcilePaidPeriod, lookupSession,
    lookupTestSubscriptionForTerm, listTestSubscriptionsForProfile,
    createCancellationPortal };
};

describe("site managed-AI Checkout boundary", () => {
  it("is unavailable in normal server configuration", async () => {
    const app = express();
    app.use(express.json());
    app.use("/api/managed-ai", createManagedAiCheckoutRouter());
    await post(app).send({ tier: "ai_5", request_id: requestId }).expect(404);
    await reconcile(app).send({ checkout_session_id: "cs_test_aiPlan123" })
      .expect(404);
  });

  it("stays unavailable in a desktop runtime even if a starter is supplied", async () => {
    const { app, start } = fixture({ domainRuntime: false });
    await post(app).send({ tier: "ai_5", request_id: requestId }).expect(404);
    expect(start).not.toHaveBeenCalled();
  });

  it("shows a private test offer only to its exact verified owner", async () => {
    const { app } = fixture();
    const offer = await request(app)
      .get("/api/managed-ai/checkout/private-test-offer")
      .set("Cookie", "helix_session=session%3Atest").expect(200);
    expect(offer.body).toEqual({
      schema: "casimirbot.managed_ai_private_test_offer.v1",
      test_mode: true, provider_calls_enabled: false,
      tiers: ["ai_5", "ai_10"],
    });
    const other = fixture({ lookup: async () => session({ profile_id: "profile:other" }) });
    await request(other.app).get("/api/managed-ai/checkout/private-test-offer")
      .set("Cookie", "helix_session=session%3Atest").expect(404);
    await post(other.app).send({ tier: "ai_5", request_id: requestId }).expect(404);
    await reconcile(other.app)
      .send({ checkout_session_id: "cs_test_aiPlan123" }).expect(404);
    expect(other.start).not.toHaveBeenCalled();
    expect(other.reconcilePaidPeriod).not.toHaveBeenCalled();
  });

  it("opens management only for an owner-bound sandbox AI subscription", async () => {
    const { app, lookupTestSubscriptionForTerm, createCancellationPortal } =
      fixture({ management: true });
    const termId = "managed_ai:stripe_invoice:in_aiPaid123";
    const result = await manage(app).send({ term_id: termId }).expect(200);
    expect(result.body).toEqual({
      schema: "casimirbot.managed_ai_management.v1",
      hosted_url: "https://billing.stripe.com/p/session/test_owner123",
    });
    expect(lookupTestSubscriptionForTerm).toHaveBeenCalledWith(
      termId, "profile:owner");
    expect(createCancellationPortal).toHaveBeenCalledWith({
      customerId: "cus_aiOwner123", subscriptionId: "sub_aiOwner123",
    });
    await manage(app).set("Origin", "http://other.example")
      .send({ term_id: termId }).expect(403);
    await manage(app).send({ term_id: termId,
      customer_id: "cus_other" }).expect(400);
    expect(createCancellationPortal).toHaveBeenCalledTimes(1);
  });

  it("keeps cancellation available when new sandbox Checkout is paused", async () => {
    const { app, start, listTestSubscriptionsForProfile } = fixture({ management: true,
      checkoutEnabled: false });
    await request(app).get("/api/managed-ai/checkout/private-test-offer")
      .set("Cookie", "helix_session=session%3Atest").expect(404);
    await post(app).send({ tier: "ai_5", request_id: requestId })
      .expect(404);
    expect(start).not.toHaveBeenCalled();
    const status = await request(app)
      .get("/api/managed-ai/checkout/management-status")
      .set("Cookie", "helix_session=session%3Atest").expect(200);
    expect(status.body).toMatchObject({ available: true,
      subscriptions: [{ termId: "managed_ai:stripe_invoice:in_aiPaid123" }] });
    expect(listTestSubscriptionsForProfile).toHaveBeenCalledWith("profile:owner");
    await manage(app).send({
      term_id: "managed_ai:stripe_invoice:in_aiPaid123",
    }).expect(200);
  });

  it("does not expose management to another profile or accept a foreign URL", async () => {
    const other = fixture({ management: true,
      lookup: async () => session({ profile_id: "profile:other" }) });
    await manage(other.app).send({
      term_id: "managed_ai:stripe_invoice:in_aiPaid123",
    }).expect(404);
    expect(other.lookupTestSubscriptionForTerm).not.toHaveBeenCalled();
    await request(other.app).get("/api/managed-ai/checkout/management-status")
      .set("Cookie", "helix_session=session%3Atest").expect(404);
    expect(other.listTestSubscriptionsForProfile).not.toHaveBeenCalled();
    const owner = fixture({ management: true });
    owner.createCancellationPortal.mockResolvedValueOnce({
      hostedUrl: "https://other.example/cancel",
    });
    await manage(owner.app).send({
      term_id: "managed_ai:stripe_invoice:in_aiPaid123",
    }).expect(503);
    owner.lookupTestSubscriptionForTerm.mockRejectedValueOnce(
      new ManagedAiCheckoutClaimError("subscription_not_found"));
    await manage(owner.app).send({
      term_id: "managed_ai:stripe_invoice:in_missing123",
    }).expect(404);
  });

  it("uses the verified cookie account and returns only a pending processor link", async () => {
    const { app, start, lookupSession } = fixture();
    const response = await post(app)
      .send({ tier: "ai_5", request_id: requestId }).expect(201);
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(response.body).toMatchObject({
      schema: "casimirbot.managed_ai_checkout.v1",
      checkout_session_id: "cs_test_aiPlan123",
      expires_at: "2026-10-10T18:00:00.000Z",
      entitlement_state: "pending_processor_verification",
    });
    expect(lookupSession).toHaveBeenCalledWith("session:test");
    expect(start).toHaveBeenCalledWith({
      profileId: "profile:owner", tier: "ai_5", requestId,
    });
  });

  it("rejects missing identity, local identity, and expired identity", async () => {
    for (const lookup of [
      async () => null,
      async () => session({ auth_mode: "local_dev_profile" }),
      async () => ({ ...session(), expires_at: "2026-10-01T00:00:00Z" }),
    ]) {
      const { app, start } = fixture({ lookup });
      await post(app).send({ tier: "ai_5", request_id: requestId }).expect(401);
      expect(start).not.toHaveBeenCalled();
    }
  });

  it("rejects cross-origin cookie use and client-supplied price or URL", async () => {
    const { app, start } = fixture();
    await post(app).set("Origin", "http://other.example")
      .send({ tier: "ai_5", request_id: requestId }).expect(403);
    await post(app).send({
      tier: "ai_5", request_id: requestId, price_id: "price_other",
    }).expect(400);
    await post(app).send({
      tier: "ai_5", request_id: requestId, return_url: "https://other.example",
    }).expect(400);
    expect(start).not.toHaveBeenCalled();
  });

  it("does not forward an untrusted hosted URL from a failed service", async () => {
    const { app, start } = fixture();
    start.mockResolvedValueOnce({
      sessionId: "cs_test_aiPlan123", hostedUrl: "https://other.example/pay",
      expiresAt: "2026-10-10T18:00:00.000Z",
    });
    await post(app).send({ tier: "ai_5", request_id: requestId }).expect(503);
  });

  it("reconciles only the signed-in owner's server-held Checkout", async () => {
    const { app, reconcilePaidPeriod } = fixture();
    const result = await reconcile(app).send({
      checkout_session_id: "cs_test_aiPlan123",
    }).expect(200);
    expect(result.body).toEqual({
      schema: "casimirbot.managed_ai_checkout_reconciliation.v1",
      entitlement_state: "active",
    });
    expect(reconcilePaidPeriod).toHaveBeenCalledWith(
      "cs_test_aiPlan123", "profile:owner");
    await reconcile(app).send({ checkout_session_id: "cs_test_aiPlan123",
      profile_id: "profile:other" }).expect(400);
    await reconcile(app).set("Origin", "http://other.example")
      .send({ checkout_session_id: "cs_test_aiPlan123" }).expect(403);
    expect(reconcilePaidPeriod).toHaveBeenCalledTimes(1);
  });

  it("keeps unknown and unverified payments distinct from active allowance", async () => {
    const { app, reconcilePaidPeriod } = fixture();
    reconcilePaidPeriod.mockRejectedValueOnce(
      new ManagedAiCheckoutClaimError("intent_not_found"));
    await reconcile(app).send({ checkout_session_id: "cs_test_aiPlan123" })
      .expect(404);
    reconcilePaidPeriod.mockRejectedValueOnce(
      new ManagedAiCheckoutProofError("invoice_unpaid"));
    await reconcile(app).send({ checkout_session_id: "cs_test_aiPlan123" })
      .expect(409);
    expect(reconcilePaidPeriod).toHaveBeenCalledTimes(2);
  });
});
