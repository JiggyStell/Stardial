import express, { type Request } from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error.js";

vi.mock("../services/webhooks.service.js", () => ({
  extractWebhookDeliveryId: vi.fn(),
  getWebhookSigningSecret: vi.fn(),
  normalizeProvider: vi.fn((provider: string) => provider.trim().toLowerCase()),
  processWebhookDelivery: vi.fn(),
  verifyWebhookSignature: vi.fn(),
}));

import {
  extractWebhookDeliveryId,
  getWebhookSigningSecret,
  processWebhookDelivery,
  verifyWebhookSignature,
} from "../services/webhooks.service.js";
import { webhooksRouter } from "./webhooks.js";

const app = express();
app.use(
  express.json({
    verify: (req, _res, body) => {
      (req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(body);
    },
  })
);
app.use("/webhooks", webhooksRouter);
app.use(errorHandler);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(extractWebhookDeliveryId).mockReturnValue("delivery-1");
  vi.mocked(getWebhookSigningSecret).mockReturnValue("test-webhook-secret");
  vi.mocked(processWebhookDelivery).mockResolvedValue({
    outcome: "processed",
    claim: {
      claimed: true,
      deliveryId: "delivery-1",
      claimToken: "claim-token",
      status: "processing",
      attempts: 1,
    },
  });
  vi.mocked(verifyWebhookSignature).mockReturnValue(true);
});

describe("webhook route authentication", () => {
  it("verifies the raw body before processing a valid delivery", async () => {
    const rawBody = '{"event":"payment"}';

    await request(app)
      .post("/webhooks/provider")
      .set("x-webhook-signature", "signature")
      .set("x-webhook-id", "delivery-1")
      .set("Content-Type", "application/json")
      .send(rawBody)
      .expect(200, { received: true, duplicate: false });

    expect(verifyWebhookSignature).toHaveBeenCalledWith(
      Buffer.from(rawBody),
      "signature",
      "test-webhook-secret"
    );
    expect(processWebhookDelivery).toHaveBeenCalledOnce();
  });

  it.each([
    ["invalid", "invalid-signature"],
    ["missing", undefined],
  ])("does not process a delivery with a %s signature", async (_label, signature) => {
    vi.mocked(verifyWebhookSignature).mockReturnValue(false);

    const req = request(app).post("/webhooks/provider").set("Content-Type", "application/json");
    if (signature) req.set("x-webhook-signature", signature);
    await req.send({ event: "payment" }).expect(401);

    expect(processWebhookDelivery).not.toHaveBeenCalled();
    expect(extractWebhookDeliveryId).not.toHaveBeenCalled();
  });
});

describe("webhook duplicate delivery processing", () => {
  it("acknowledges an already-completed duplicate delivery idempotently with 200", async () => {
    const rawBody = '{"event":"payment.completed"}';
    vi.mocked(processWebhookDelivery).mockResolvedValueOnce({
      outcome: "duplicate",
      claim: {
        claimed: false,
        deliveryId: "delivery-dup-completed",
        claimToken: null,
        status: "completed",
        attempts: 1,
      },
    });

    await request(app)
      .post("/webhooks/Stripe")
      .set("x-webhook-signature", "valid-sig")
      .set("x-webhook-id", "delivery-dup-completed")
      .set("Content-Type", "application/json")
      .send(rawBody)
      .expect(200, { received: true, duplicate: true });

    expect(processWebhookDelivery).toHaveBeenCalledWith(
      "stripe",
      "delivery-dup-completed",
      { event: "payment.completed" },
      Buffer.from(rawBody)
    );
  });

  it("acknowledges an in-flight duplicate redelivery idempotently while status is processing", async () => {
    vi.mocked(processWebhookDelivery).mockResolvedValueOnce({
      outcome: "duplicate",
      claim: {
        claimed: false,
        deliveryId: "delivery-in-flight",
        claimToken: null,
        status: "processing",
        attempts: 1,
      },
    });

    await request(app)
      .post("/webhooks/provider")
      .set("x-webhook-signature", "valid-sig")
      .set("x-webhook-id", "delivery-in-flight")
      .set("Content-Type", "application/json")
      .send('{"event":"payment.pending"}')
      .expect(200, { received: true, duplicate: true });
  });

  it("processes the first delivery and marks a repeated request with the same delivery ID as duplicate", async () => {
    const rawBody = '{"event":"payout.settled","id":"evt_123"}';
    vi.mocked(processWebhookDelivery)
      .mockResolvedValueOnce({
        outcome: "processed",
        claim: {
          claimed: true,
          deliveryId: "delivery-repeat-1",
          claimToken: "claim-token-1",
          status: "processing",
          attempts: 1,
        },
      })
      .mockResolvedValueOnce({
        outcome: "duplicate",
        claim: {
          claimed: false,
          deliveryId: "delivery-repeat-1",
          claimToken: null,
          status: "completed",
          attempts: 1,
        },
      });

    await request(app)
      .post("/webhooks/provider")
      .set("x-webhook-signature", "valid-sig")
      .set("x-webhook-id", "delivery-repeat-1")
      .set("Content-Type", "application/json")
      .send(rawBody)
      .expect(200, { received: true, duplicate: false });

    await request(app)
      .post("/webhooks/provider")
      .set("x-webhook-signature", "valid-sig")
      .set("x-webhook-id", "delivery-repeat-1")
      .set("Content-Type", "application/json")
      .send(rawBody)
      .expect(200, { received: true, duplicate: true });

    expect(processWebhookDelivery).toHaveBeenCalledTimes(2);
    expect(processWebhookDelivery).toHaveBeenNthCalledWith(
      1,
      "provider",
      "delivery-repeat-1",
      { event: "payout.settled", id: "evt_123" },
      Buffer.from(rawBody)
    );
    expect(processWebhookDelivery).toHaveBeenNthCalledWith(
      2,
      "provider",
      "delivery-repeat-1",
      { event: "payout.settled", id: "evt_123" },
      Buffer.from(rawBody)
    );
  });

  it("acknowledges duplicate deliveries identified via x-delivery-id header or payload fallback", async () => {
    vi.mocked(processWebhookDelivery).mockResolvedValue({
      outcome: "duplicate",
      claim: {
        claimed: false,
        deliveryId: "delivery-from-header",
        claimToken: null,
        status: "completed",
        attempts: 2,
      },
    });

    await request(app)
      .post("/webhooks/provider")
      .set("x-webhook-signature", "valid-sig")
      .set("x-delivery-id", "delivery-from-header")
      .set("Content-Type", "application/json")
      .send('{"event":"payment"}')
      .expect(200, { received: true, duplicate: true });

    expect(processWebhookDelivery).toHaveBeenLastCalledWith(
      "provider",
      "delivery-from-header",
      { event: "payment" },
      Buffer.from('{"event":"payment"}')
    );

    vi.mocked(extractWebhookDeliveryId).mockReturnValueOnce("delivery-from-body");
    await request(app)
      .post("/webhooks/provider")
      .set("x-webhook-signature", "valid-sig")
      .set("Content-Type", "application/json")
      .send('{"event":"payment","delivery_id":"delivery-from-body"}')
      .expect(200, { received: true, duplicate: true });

    expect(processWebhookDelivery).toHaveBeenLastCalledWith(
      "provider",
      "delivery-from-body",
      { event: "payment", delivery_id: "delivery-from-body" },
      Buffer.from('{"event":"payment","delivery_id":"delivery-from-body"}')
    );
  });
});
