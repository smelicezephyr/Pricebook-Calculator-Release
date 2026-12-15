import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { pool } from "./db";
import {
  APPROVED_RESEND_DOMAIN,
  RESEND_WEBHOOK_MAX_BYTES,
  getTestBudgetSummary,
  processResendDeliveryEvent,
  reconcilePendingDeliveryEvents,
  registerResendWebhookRoute,
  resolveNotificationStateTransition,
  scheduleNotification,
  setEmailTransportForTests,
} from "./notificationService";

function makeSyntheticWhsec(): { secret: string; rawKey: Buffer } {
  const rawKey = randomBytes(32);
  return { secret: `whsec_${rawKey.toString("base64")}`, rawKey };
}

function signSvix(params: {
  rawKey: Buffer;
  svixId: string;
  svixTimestamp: string;
  rawBody: string;
  extraInvalidPrefix?: boolean;
}): string {
  const sig = createHmac("sha256", params.rawKey)
    .update(`${params.svixId}.${params.svixTimestamp}.${params.rawBody}`)
    .digest("base64");
  return params.extraInvalidPrefix ? `v1,invalidSig== v1,${sig}` : `v1,${sig}`;
}

test("P6F1-1. HTTP route security: valid signed webhook (multi-sig), missing/invalid sig, missing secret, expired/future timestamp, modified body, oversized 413 before parsing, unsupported content-type 415, and malformed JSON 400", async () => {
  const scope = `p6f1-http-${randomUUID().slice(0, 8)}`;
  const { secret, rawKey } = makeSyntheticWhsec();
  const prevSecret = process.env.RESEND_WEBHOOK_SECRET;
  const msgId = `msg_${scope}`;

  await pool.query(
    `INSERT INTO notification_outbox (business_event_key, notification_type, recipient_email_masked, recipient_hash, environment, delivery_mode, state, provider_message_id, allow_auto_replay)
     VALUES ($1, 'connectivity_test', 'te***@example.invalid', $2, $3, 'test_allowlist', 'accepted', $4, false)`,
    [`${scope}:ev`, `hash_${scope}`, scope, msgId],
  );

  const server = createServer();
  const app = express();
  // Mount Resend webhook BEFORE global express.json() — exact production middleware order
  registerResendWebhookRoute(app, { environmentScopeForTest: scope });
  app.use(express.json({ limit: "25mb" }));
  server.on("request", app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    const validPayload = JSON.stringify({
      type: "email.delivered",
      created_at: "2026-12-15T13:45:00.000Z",
      data: { email_id: msgId, from: `Pricebook Calculator <notifications@${APPROVED_RESEND_DOMAIN}>` },
    });
    const nowSec = Math.floor(Date.now() / 1000);

    // 1) Missing signing secret -> 401 fail-closed
    delete process.env.RESEND_WEBHOOK_SECRET;
    const svixId0 = `svix_${scope}_0`;
    const rNoSec = await fetch(`${base}/api/webhooks/resend`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "svix-id": svixId0,
        "svix-timestamp": String(nowSec),
        "svix-signature": signSvix({ rawKey, svixId: svixId0, svixTimestamp: String(nowSec), rawBody: validPayload }),
      },
      body: validPayload,
    });
    assert.equal(rNoSec.status, 401);

    // Enable synthetic signing secret for remaining HTTP checks
    process.env.RESEND_WEBHOOK_SECRET = secret;

    // 2) Missing signature -> 401
    const rNoSig = await fetch(`${base}/api/webhooks/resend`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: validPayload,
    });
    assert.equal(rNoSig.status, 401);

    // 3) Invalid signature -> 401
    const rBadSig = await fetch(`${base}/api/webhooks/resend`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "svix-id": `svix_${scope}_bad`,
        "svix-timestamp": String(nowSec),
        "svix-signature": "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      },
      body: validPayload,
    });
    assert.equal(rBadSig.status, 401);

    // 4) Expired timestamp (> 5 min old) -> 401
    const oldTs = String(nowSec - 400);
    const rOld = await fetch(`${base}/api/webhooks/resend`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "svix-id": `svix_${scope}_old`,
        "svix-timestamp": oldTs,
        "svix-signature": signSvix({ rawKey, svixId: `svix_${scope}_old`, svixTimestamp: oldTs, rawBody: validPayload }),
      },
      body: validPayload,
    });
    assert.equal(rOld.status, 401);

    // 5) Excessively future timestamp (> 5 min ahead) -> 401
    const futTs = String(nowSec + 400);
    const rFut = await fetch(`${base}/api/webhooks/resend`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "svix-id": `svix_${scope}_fut`,
        "svix-timestamp": futTs,
        "svix-signature": signSvix({ rawKey, svixId: `svix_${scope}_fut`, svixTimestamp: futTs, rawBody: validPayload }),
      },
      body: validPayload,
    });
    assert.equal(rFut.status, 401);

    // 6) Modified request body after signing -> 401
    const modId = `svix_${scope}_mod`;
    const rMod = await fetch(`${base}/api/webhooks/resend`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "svix-id": modId,
        "svix-timestamp": String(nowSec),
        "svix-signature": signSvix({ rawKey, svixId: modId, svixTimestamp: String(nowSec), rawBody: validPayload }),
      },
      body: validPayload + " ",
    });
    assert.equal(rMod.status, 401);

    // 7) Oversized request (> 100,000 bytes) rejected with 413 BEFORE JSON parsing
    const bigBody = JSON.stringify({ type: "email.delivered", pad: "x".repeat(RESEND_WEBHOOK_MAX_BYTES + 500) });
    const rBig = await fetch(`${base}/api/webhooks/resend`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: bigBody,
    });
    assert.equal(rBig.status, 413);

    // 8) Unsupported Content-Type -> 415
    const rCt = await fetch(`${base}/api/webhooks/resend`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: validPayload,
    });
    assert.equal(rCt.status, 415);

    // 9) Signed malformed JSON -> 400 (signature verified BEFORE JSON.parse)
    const badJson = "{not-valid-json";
    const badJsonId = `svix_${scope}_malformed`;
    const rBadJson = await fetch(`${base}/api/webhooks/resend`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "svix-id": badJsonId,
        "svix-timestamp": String(nowSec),
        "svix-signature": signSvix({ rawKey, svixId: badJsonId, svixTimestamp: String(nowSec), rawBody: badJson }),
      },
      body: badJson,
    });
    assert.equal(rBadJson.status, 400);

    // 10) Valid signed webhook with multi-signature header -> 200 and transitions accepted -> delivered
    const okId = `svix_${scope}_ok`;
    const rOk = await fetch(`${base}/api/webhooks/resend`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "svix-id": okId,
        "svix-timestamp": String(nowSec),
        "svix-signature": signSvix({
          rawKey,
          svixId: okId,
          svixTimestamp: String(nowSec),
          rawBody: validPayload,
          extraInvalidPrefix: true,
        }),
      },
      body: validPayload,
    });
    assert.equal(rOk.status, 200);
    const okJson: any = await rOk.json();
    assert.equal(okJson.received, true);
    assert.equal(okJson.processed, true);
    assert.equal(okJson.stateChanged, true);
    assert.equal(okJson.finalState, "delivered");

    const { rows: [evRow] } = await pool.query(
      `SELECT payload_summary FROM notification_delivery_events WHERE provider_event_id = $1`,
      [okId],
    );
    assert.equal(evRow.payload_summary.providerEventTimestamp, "2026-12-15T13:45:00.000Z");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    if (prevSecret === undefined) delete process.env.RESEND_WEBHOOK_SECRET;
    else process.env.RESEND_WEBHOOK_SECRET = prevSecret;
    await pool.query(`DELETE FROM notification_delivery_events WHERE environment = $1`, [scope]).catch(() => {});
    await pool.query(`DELETE FROM notification_outbox WHERE environment = $1`, [scope]).catch(() => {});
  }
});

test("P6F1-2. Atomicity & concurrency: sequential/concurrent duplicates, concurrent distinct events, DB failure after event insert & after outbox update roll back completely, and retry succeeds cleanly", async () => {
  const scope = `p6f1-atom-${randomUUID().slice(0, 8)}`;
  const msgId = `msg_${scope}`;
  const recHash = `hash_${scope}`;

  const { rows: [outbox] } = await pool.query(
    `INSERT INTO notification_outbox (business_event_key, notification_type, recipient_email_masked, recipient_hash, environment, delivery_mode, state, provider_message_id, allow_auto_replay)
     VALUES ($1, 'connectivity_test', 'te***@example.invalid', $2, $3, 'test_allowlist', 'accepted', $4, false)
     RETURNING id`,
    [`${scope}:ev`, recHash, scope, msgId],
  );

  try {
    // 1) DB failure AFTER event insertion rolls back completely (event NOT persisted, outbox NOT updated)
    await assert.rejects(
      () =>
        processResendDeliveryEvent({
          providerEventId: `${scope}:rollback-1`,
          eventType: "email.delivered",
          providerMessageId: msgId,
          senderFrom: `notifications@${APPROVED_RESEND_DOMAIN}`,
          environmentScopeForTest: scope,
          txHookForTest: async (stage) => {
            if (stage === "after_event_insert") throw new Error("sim_fail_after_event_insert");
          },
        }),
      /sim_fail_after_event_insert/,
    );
    const evAfter1 = await pool.query(`SELECT id FROM notification_delivery_events WHERE provider_event_id = $1`, [`${scope}:rollback-1`]);
    const obAfter1 = await pool.query(`SELECT state FROM notification_outbox WHERE id = $1`, [outbox.id]);
    assert.equal(evAfter1.rows.length, 0, "Event insert must roll back");
    assert.equal(obAfter1.rows[0].state, "accepted", "Outbox state must remain unchanged after rollback");

    // 2) DB failure AFTER outbox update rolls back completely (neither event, nor outbox, nor suppression persisted)
    await assert.rejects(
      () =>
        processResendDeliveryEvent({
          providerEventId: `${scope}:rollback-2`,
          eventType: "email.bounced",
          providerMessageId: msgId,
          senderFrom: `notifications@${APPROVED_RESEND_DOMAIN}`,
          environmentScopeForTest: scope,
          txHookForTest: async (stage) => {
            if (stage === "after_outbox_update") throw new Error("sim_fail_after_outbox_update");
          },
        }),
      /sim_fail_after_outbox_update/,
    );
    const evAfter2 = await pool.query(`SELECT id FROM notification_delivery_events WHERE provider_event_id = $1`, [`${scope}:rollback-2`]);
    const obAfter2 = await pool.query(`SELECT state FROM notification_outbox WHERE id = $1`, [outbox.id]);
    const supAfter2 = await pool.query(`SELECT id FROM notification_suppression_list WHERE recipient_hash = $1`, [recHash]);
    assert.equal(evAfter2.rows.length, 0);
    assert.equal(obAfter2.rows[0].state, "accepted");
    assert.equal(supAfter2.rows.length, 0);

    // 3) Retry of previously rolled-back event succeeds cleanly!
    const retryOk = await processResendDeliveryEvent({
      providerEventId: `${scope}:rollback-1`,
      eventType: "email.delivered",
      providerMessageId: msgId,
      senderFrom: `notifications@${APPROVED_RESEND_DOMAIN}`,
      environmentScopeForTest: scope,
    });
    assert.equal(retryOk.processed, true);
    assert.equal(retryOk.finalState, "delivered");

    // 4) Sequential duplicate returns duplicate:true without error
    const seqDup = await processResendDeliveryEvent({
      providerEventId: `${scope}:rollback-1`,
      eventType: "email.delivered",
      providerMessageId: msgId,
      senderFrom: `notifications@${APPROVED_RESEND_DOMAIN}`,
      environmentScopeForTest: scope,
    });
    assert.equal(seqDup.duplicate, true);
    assert.equal(seqDup.processed, false);

    // 5) 6 concurrent duplicate events produce strictly 1 processed and 5 duplicates (zero 500s!)
    const concDup = await Promise.all(
      Array.from({ length: 6 }, () =>
        processResendDeliveryEvent({
          providerEventId: `${scope}:conc-dup`,
          eventType: "email.sent",
          providerMessageId: msgId,
          senderFrom: `notifications@${APPROVED_RESEND_DOMAIN}`,
          environmentScopeForTest: scope,
        }),
      ),
    );
    assert.equal(concDup.filter((r) => r.processed).length, 1);
    assert.equal(concDup.filter((r) => r.duplicate).length, 5);

    // 6) Concurrent distinct events targeting the same notification serialize cleanly to highest precedence (complained)
    await Promise.all([
      processResendDeliveryEvent({
        providerEventId: `${scope}:dist-sent`,
        eventType: "email.sent",
        providerMessageId: msgId,
        senderFrom: `notifications@${APPROVED_RESEND_DOMAIN}`,
        environmentScopeForTest: scope,
      }),
      processResendDeliveryEvent({
        providerEventId: `${scope}:dist-bounce`,
        eventType: "email.bounced",
        providerMessageId: msgId,
        senderFrom: `notifications@${APPROVED_RESEND_DOMAIN}`,
        environmentScopeForTest: scope,
      }),
      processResendDeliveryEvent({
        providerEventId: `${scope}:dist-complain`,
        eventType: "email.complained",
        providerMessageId: msgId,
        senderFrom: `notifications@${APPROVED_RESEND_DOMAIN}`,
        environmentScopeForTest: scope,
      }),
    ]);
    const obFinal = await pool.query(`SELECT state FROM notification_outbox WHERE id = $1`, [outbox.id]);
    const supFinal = await pool.query(`SELECT reason, resolved_at FROM notification_suppression_list WHERE recipient_hash = $1`, [recHash]);
    assert.equal(obFinal.rows[0].state, "complained", "Highest-precedence complained must win regardless of arrival order");
    assert.equal(supFinal.rows[0].reason, "complained", "Complaint suppression must not be weakened by concurrent bounce");
    assert.equal(supFinal.rows[0].resolved_at, null);
  } finally {
    await pool.query(`DELETE FROM notification_suppression_list WHERE recipient_hash = $1`, [recHash]).catch(() => {});
    await pool.query(`DELETE FROM notification_delivery_events WHERE environment = $1`, [scope]).catch(() => {});
    await pool.query(`DELETE FROM notification_outbox WHERE environment = $1`, [scope]).catch(() => {});
  }
});

test("P6F1-3. Deterministic transition matrix, suppression preservation, domain/environment isolation, unknown & early-arriving event reconciliation, unsupported events, zero outbound email & zero budget consumption", async () => {
  const scope = `p6f1-ord-${randomUUID().slice(0, 8)}`;
  const otherScope = `p6f1-other-${randomUUID().slice(0, 8)}`;
  const approvedFrom = `Pricebook Calculator <notifications@${APPROVED_RESEND_DOMAIN}>`;

  // Pure matrix assertions
  assert.equal(resolveNotificationStateTransition("delivered", "accepted").applied, false);
  assert.equal(resolveNotificationStateTransition("delivered", "deferred").applied, false);
  assert.equal(resolveNotificationStateTransition("bounced", "accepted").applied, false);
  assert.equal(resolveNotificationStateTransition("complained", "accepted").applied, false);
  assert.equal(resolveNotificationStateTransition("complained", "delivered").applied, false);
  assert.equal(resolveNotificationStateTransition("complained", "bounced").applied, false);
  assert.equal(resolveNotificationStateTransition("delivered", "bounced").applied, true);
  assert.equal(resolveNotificationStateTransition("delivered", "complained").applied, true);
  assert.equal(resolveNotificationStateTransition("bounced", "complained").applied, true);
  assert.equal(resolveNotificationStateTransition("bounced", "delivered").applied, false);
  assert.equal(resolveNotificationStateTransition("failed", "delivered").applied, true);
  assert.equal(resolveNotificationStateTransition("failed", "accepted").applied, false);

  const hashesToClean: string[] = [];
  let outboundCalls = 0;
  const prevAllow = process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST;
  const approvedRecipient = `owner-${scope}@example.invalid`;
  process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST = approvedRecipient;

  try {
    // 1) Unrelated sending domain ignored without creating delivery history or touching outbox/suppression
    const unrelatedRes = await processResendDeliveryEvent({
      providerEventId: `${scope}:unrelated-domain`,
      eventType: "email.bounced",
      providerMessageId: `msg_unrelated_${scope}`,
      senderFrom: "Billing <billing@other-company.example.com>",
      environmentScopeForTest: scope,
    });
    assert.equal(unrelatedRes.ignored, true);
    assert.equal(unrelatedRes.ignoreReason, "unrelated_sending_domain");
    const unrelatedRows = await pool.query(`SELECT id FROM notification_delivery_events WHERE provider_event_id = $1`, [`${scope}:unrelated-domain`]);
    assert.equal(unrelatedRows.rows.length, 0);

    // 2) Unsupported event types (email.opened, email.clicked, email.suppressed) safely ignored
    for (const evType of ["email.opened", "email.clicked", "email.suppressed"]) {
      const unsup = await processResendDeliveryEvent({
        providerEventId: `${scope}:unsup:${evType}`,
        eventType: evType,
        providerMessageId: `msg_${scope}`,
        senderFrom: approvedFrom,
        environmentScopeForTest: scope,
      });
      assert.equal(unsup.ignored, true);
      assert.equal(unsup.ignoreReason, "unsupported_event_type");
    }

    // 3) Cross-environment provider_message_id isolation: outbox exists in otherScope, webhook arrives in scope -> must NOT mutate otherScope!
    const crossMsgId = `msg_cross_${scope}`;
    const crossHash = `hash_cross_${scope}`;
    hashesToClean.push(crossHash);
    await pool.query(
      `INSERT INTO notification_outbox (business_event_key, notification_type, recipient_email_masked, recipient_hash, environment, delivery_mode, state, provider_message_id, allow_auto_replay)
       VALUES ($1, 'connectivity_test', 'cr***@example.invalid', $2, $3, 'test_allowlist', 'accepted', $4, false)`,
      [`${otherScope}:cross`, crossHash, otherScope, crossMsgId],
    );
    const crossEv = await processResendDeliveryEvent({
      providerEventId: `${scope}:cross-env`,
      eventType: "email.bounced",
      providerMessageId: crossMsgId,
      senderFrom: approvedFrom,
      environmentScopeForTest: scope,
    });
    assert.equal(crossEv.correlated, false, "Cross-environment message ID must not correlate");
    const otherOb = await pool.query(`SELECT state FROM notification_outbox WHERE provider_message_id = $1 AND environment = $2`, [crossMsgId, otherScope]);
    assert.equal(otherOb.rows[0].state, "accepted", "Other environment outbox row must remain untouched");
    const crossSup = await pool.query(`SELECT id FROM notification_suppression_list WHERE recipient_hash = $1`, [crossHash]);
    assert.equal(crossSup.rows.length, 0, "Uncorrelated/cross-env bounce must NOT suppress recipient");

    // 4) Unknown provider_message_id: does NOT create synthetic outbox row or suppress any recipient
    const unknownMsgId = `msg_unknown_${scope}`;
    const unkEv = await processResendDeliveryEvent({
      providerEventId: `${scope}:unknown-msg`,
      eventType: "email.delivered",
      providerMessageId: unknownMsgId,
      senderFrom: approvedFrom,
      environmentScopeForTest: scope,
    });
    assert.equal(unkEv.correlated, false);
    const synthOutbox = await pool.query(`SELECT id FROM notification_outbox WHERE provider_message_id = $1`, [unknownMsgId]);
    assert.equal(synthOutbox.rows.length, 0, "No synthetic outbox row created for unknown provider ID");

    // 5) Out-of-order DB verification: delivered -> late sent & late delivery_delayed do NOT regress; delivered -> bounce DOES supersede; bounce -> late sent does NOT regress or clear suppression
    const ordMsgId = `msg_ord_${scope}`;
    const ordHash = `hash_ord_${scope}`;
    hashesToClean.push(ordHash);
    const { rows: [ordOb] } = await pool.query(
      `INSERT INTO notification_outbox (business_event_key, notification_type, recipient_email_masked, recipient_hash, environment, delivery_mode, state, provider_message_id, allow_auto_replay)
       VALUES ($1, 'connectivity_test', 'or***@example.invalid', $2, $3, 'test_allowlist', 'accepted', $4, false)
       RETURNING id`,
      [`${scope}:ord`, ordHash, scope, ordMsgId],
    );
    await processResendDeliveryEvent({ providerEventId: `${scope}:o1`, eventType: "email.delivered", providerMessageId: ordMsgId, senderFrom: approvedFrom, environmentScopeForTest: scope });
    const lateSent = await processResendDeliveryEvent({ providerEventId: `${scope}:o2`, eventType: "email.sent", providerMessageId: ordMsgId, senderFrom: approvedFrom, environmentScopeForTest: scope });
    assert.equal(lateSent.stateChanged, false);
    assert.equal(lateSent.finalState, "delivered");
    const lateDelay = await processResendDeliveryEvent({ providerEventId: `${scope}:o3`, eventType: "email.delivery_delayed", providerMessageId: ordMsgId, senderFrom: approvedFrom, environmentScopeForTest: scope });
    assert.equal(lateDelay.stateChanged, false);
    assert.equal(lateDelay.finalState, "delivered");
    // Audit history retains late events even when state didn't change
    const lateAudit = await pool.query(`SELECT COUNT(*)::int AS cnt FROM notification_delivery_events WHERE outbox_id = $1`, [ordOb.id]);
    assert.equal(lateAudit.rows[0].cnt, 3);
    // Delivered -> valid bounce supersedes & suppresses
    const postBounce = await processResendDeliveryEvent({ providerEventId: `${scope}:o4`, eventType: "email.bounced", providerMessageId: ordMsgId, senderFrom: approvedFrom, environmentScopeForTest: scope });
    assert.equal(postBounce.stateChanged, true);
    assert.equal(postBounce.finalState, "bounced");
    // Late sent after bounce does NOT regress state or clear suppression
    const afterBounceSent = await processResendDeliveryEvent({ providerEventId: `${scope}:o5`, eventType: "email.sent", providerMessageId: ordMsgId, senderFrom: approvedFrom, environmentScopeForTest: scope });
    assert.equal(afterBounceSent.stateChanged, false);
    assert.equal(afterBounceSent.finalState, "bounced");
    const supCheck = await pool.query(`SELECT reason, resolved_at FROM notification_suppression_list WHERE recipient_hash = $1`, [ordHash]);
    assert.equal(supCheck.rows[0].reason, "bounced");
    assert.equal(supCheck.rows[0].resolved_at, null);

    // 6) Early-arriving event reconciliation: verified email.delivered arrives BEFORE scheduleNotification persists provider_message_id!
    const earlyMsgId = `msg_early_${scope}`;
    const earlyEv = await processResendDeliveryEvent({
      providerEventId: `${scope}:early-deliv`,
      eventType: "email.delivered",
      providerMessageId: earlyMsgId,
      senderFrom: approvedFrom,
      environmentScopeForTest: scope,
    });
    assert.equal(earlyEv.processed, true);
    assert.equal(earlyEv.correlated, false);

    setEmailTransportForTests({
      async send() {
        outboundCalls += 1;
        return { ok: true, status: 200, messageId: earlyMsgId };
      },
    });
    const sentEarly = await scheduleNotification({
      businessEventKey: `${scope}:early-send`,
      notificationType: "connectivity_test",
      recipientEmail: approvedRecipient,
      templateData: {},
      overrideModeForTest: "test_allowlist",
      environmentScopeForTest: scope,
    });
    assert.equal(sentEarly.state, "delivered", "Early-arriving verified email.delivered must reconcile automatically once provider_message_id is persisted");
    assert.equal(outboundCalls, 1, "Webhook processing must never trigger additional outbound emails");

    // Re-running reconciliation is idempotent (0 additional reconciliations)
    const reconAgain = await reconcilePendingDeliveryEvents({
      outboxId: sentEarly.outboxId,
      providerMessageId: earlyMsgId,
      environmentScope: scope,
    });
    assert.equal(reconAgain.reconciledCount, 0);

    // 7) Real persistent development budget & outbox row 127 remain completely untouched!
    const devBudget = await getTestBudgetSummary("development");
    assert.equal(devBudget.reservedOrConsumed, 1, "Persistent dev budget must remain 1/5");
    assert.equal(devBudget.remaining, 4, "Persistent dev budget remaining must remain 4/5");
    const { rows: [row127] } = await pool.query(`SELECT state, provider_message_id FROM notification_outbox WHERE id = 127`);
    assert.equal(row127?.state, "accepted");
    assert.equal(row127?.provider_message_id, "01a279da-51e6-7145-8ae2-0b7f2e3422fe");
  } finally {
    setEmailTransportForTests(null);
    if (prevAllow === undefined) delete process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST;
    else process.env.EMAIL_TEST_RECIPIENT_ALLOWLIST = prevAllow;
    if (hashesToClean.length) {
      await pool.query(`DELETE FROM notification_suppression_list WHERE recipient_hash = ANY($1::text[])`, [hashesToClean]).catch(() => {});
    }
    await pool.query(`DELETE FROM notification_delivery_events WHERE environment = ANY($1::text[])`, [[scope, otherScope]]).catch(() => {});
    await pool.query(`DELETE FROM notification_outbox WHERE environment = ANY($1::text[])`, [[scope, otherScope]]).catch(() => {});
  }
});
