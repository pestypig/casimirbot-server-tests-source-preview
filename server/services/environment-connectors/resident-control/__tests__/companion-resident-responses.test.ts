import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startDesktopProviderCredentialBroker } from
  "../../../../../apps/desktop/src/provider-credential-broker";
import { buildCompanionResidentProviderRequest } from
  "../../../../../shared/helix-companion-resident-provider-request";
import { approvedContractResponsesSession } from
  "../../../../../apps/desktop/src/setup-contract-responses-authorization";
import { SetupContractStore } from
  "../../../local-supervisor/setup-contract-store";
import { createDesktopBrokerCompanionResidentProgramTransport } from
  "../../temporal-plans/responses-action-broker-transport";
import { CompanionResidentProgramStore } from
  "../companion-resident-program-store";
import { requestCompanionResidentChestAction, requestCompanionResidentProgram } from
  "../companion-resident-responses";
import { CompanionResidentSession } from
  "../companion-resident-session";

const now = new Date("2026-11-11T12:00:00.000Z");
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0))
  rmSync(dir, { recursive: true, force: true }); });

function fixture(constructionDefense = false, chestTransfer = false) {
  const dir = mkdtempSync(path.join(tmpdir(), "resident-response-"));
  dirs.push(dir);
  const identity = { profileRef: "profile:one", accountSessionId: "session:one",
    nativeSessionCreatedAt: now.toISOString(), deviceRef: "device:one",
    executableSha256: "a".repeat(64), packageSha256: "b".repeat(64),
    mcpClientRef: "client:one", continuationRef: "task:one",
    supervisorClientSessionRef: "supervisor:one",
    supervisorAccountSessionId: "supervisor-session:one" };
  const scope: Parameters<typeof CompanionResidentSession.createReviewed>[1]["scope"] = { branch: "companion_resident_session" as const,
    hosted_room_ref: "shared_realtime_room:79989989-5afb-4d92-9b27-01eb217992ac",
    local_room_ref: "shared_realtime_room:3577b91c-ee9a-44cd-a363-f58ad3b87dac",
    environment_binding_ref: "environment:one", world_ref: "world:one",
    companion_ref: "companion:one", incarnation_ref: "incarnation:one",
    owner_player_ref: "player:one",
    capabilities: chestTransfer ? ["navigate", "chest_transfer"]
      : constructionDefense ? ["follow", "command_build", "defend"] : ["follow", "command_build"],
    ...(chestTransfer ? { chest_transfer: {
      decision_driver: "responses" as const, dimension_id: "minecraft:overworld",
      item: "minecraft:cobblestone", count: 5, source_before: 12, destination_before: 8,
      source: { block: "minecraft:chest" as const, anchor: { x: 7, y: 68, z: 7 },
        approach: { x: 7, y: 68, z: 8 } },
      destination: { block: "minecraft:chest" as const, anchor: { x: 9, y: 68, z: 7 },
        approach: { x: 9, y: 68, z: 8 } },
    } } : {}),
    protected_box: { min: { x: -2, y: 63, z: -2 },
      max: { x: 2, y: 68, z: 2 } },
    duration_seconds: 3_600 as const, player_control_enabled: false as const,
    force_load_enabled: false as const };
  const setupStore = new SetupContractStore(() => now.getTime());
  const proposal = setupStore.propose({ identity, intent: {
    schema: "helix.setup_contract_intent.v1",
    request_id: "e45e34b9-c425-4fc2-946f-b2dd71ee83d0",
    declared_task_summary: "Resident companion session",
    requested_lease_seconds: 3_600, scopes: [scope] } });
  setupStore.approveOwner({ requestId: proposal.intent.request_id,
    owner: { profileRef: identity.profileRef,
      accountSessionId: identity.accountSessionId,
      deviceRef: identity.deviceRef,
      executableSha256: identity.executableSha256,
      packageSha256: identity.packageSha256 },
    expectedRevision: proposal.reviewRevision });
  const review = { requestId: proposal.intent.request_id, identity, scope };
  const session = CompanionResidentSession.createReviewed(dir,
    review, setupStore, now);
  const facts = { sessionId: session.inspect().session_id,
    worldId: "world:one", companionId: "companion:one",
    incarnationId: "incarnation:one",
    ownerReviewRef: session.inspect().owner_review_ref,
    capabilities: scope.capabilities,
    hostedRoomRef: scope.hosted_room_ref, localRoomRef: scope.local_room_ref,
    environmentBindingRef: "environment:one", sourceCurrent: true,
    ownerPlayerRef: "player:one", authorityCurrent: true,
    worldLoaded: true, playerSafe: true, manualOverrideInactive: true };
  session.resumeReviewed(review, setupStore, facts, now);
  const profile = chestTransfer ? "chest_transfer" : constructionDefense ? "construction" : "movement";
  const objective = chestTransfer ? "Move five cobblestone from Chest A to Chest B."
    : constructionDefense ? "Build the surveyed wall" : "Follow me";
  session.startTask({ id: "task:first", objective, profile }, now);
  const programs = new CompanionResidentProgramStore(dir, session,
    "task:first", 1);
  const menu: Parameters<typeof buildCompanionResidentProviderRequest>[0] = { model: "gpt-4o-mini", session_id: session.inspect().session_id,
    task_id: "task:first", task_generation: 1, task_revision: 1,
    world_id: "world:one", profile,
    capabilities: chestTransfer ? ["navigate", "chest_transfer"]
      : constructionDefense ? ["follow", "command_build"] : ["follow"],
    ...(chestTransfer ? { chest_turn: {
      item: "minecraft:cobblestone", count: 5, reviewed_source_count: 12,
      reviewed_destination_count: 8, measured_source_count: null, measured_destination_count: null,
      carried_for_job: 0, at_source_approach: true, at_destination_approach: false,
      available_actions: ["withdraw", "approach_source", "pause"],
    } } : {}),
    objective, observation_summary: "Actor is near owner.",
    event_summaries: [], checkpoint_summary: "" };
  const snapshot = () => ({ menu, dependencyRevision: 1, facts,
    responsesReleaseCurrent: true });
  return { session, programs, setupStore, review, facts, menu, snapshot };
}

const providerAnswer = { id: "resp:resident", object: "response",
  status: "completed", output: [{ type: "message", role: "assistant",
    status: "completed", content: [{ type: "output_text",
      text: JSON.stringify({ source: "function step(api) { api.follow(); }",
        rationale_code: "follow_owner" }) }] }] };

describe("resident generated program Responses admission", () => {
  it("admits a construction program while keeping self-defense native", async () => {
    const f = fixture(true);
    const transport = vi.fn(async () => Response.json(providerAnswer));
    const result = await requestCompanionResidentProgram({
      ...f, loadVerifiedSource: async () => f.snapshot(),
      signal: new AbortController().signal, now: () => now, transport,
    });
    expect(result).toMatchObject({ admitted: true });
    expect(transport).toHaveBeenCalledWith(expect.objectContaining({
      capabilities: ["follow", "command_build"],
    }));
  });

  it("rebuilds a fixed no-tools request without the old shelter quota", () => {
    const f = fixture();
    const request = buildCompanionResidentProviderRequest(f.menu);
    expect(request).toMatchObject({ store: false, tools: [],
      parallel_tool_calls: false, max_output_tokens: 8_192 });
    expect(JSON.stringify(request)).not.toMatch(/remaining_placements|allowed_radius_blocks/);
    expect(JSON.stringify(request)).toContain("api.return_to_owner()");
    expect(request.input[0].content).toContain("Effect calls submit a request and do not return results");
    expect(request.input[0].content).toContain("Return the entire conditional procedure");
    expect(request.input[0].content).toContain("Only request api.inventory() when no measured baseline exists");
    expect(JSON.stringify(request)).not.toContain("api.return()");
    expect(() => buildCompanionResidentProviderRequest({ ...f.menu,
      capabilities: ["follow", "follow"] })).toThrow();
  });

  it("preserves the reference and every selected construction capability in the provider request", () => {
    const f = fixture();
    const build_reference = { reference_sha256: "sha256:" + "a".repeat(64),
      cells: [{ x: 4, y: 64, z: 9, block: "minecraft:cobblestone" }] };
    const capabilities = ["follow", "navigate", "inventory", "receive_items", "return_items",
      "craft", "equip", "mine", "native_place", "command_build"] as const;
    const request = buildCompanionResidentProviderRequest({ ...f.menu,
      profile: "construction", build_reference, capabilities: [...capabilities] });
    const task = request.input.find(message => message.role === "user");
    expect(JSON.parse(task!.content)).toMatchObject({ capabilities, build_reference });
    expect(request.input.some(message =>
      message.role === "system" && message.content.includes("api.build_reference().cells"))).toBe(true);
    expect(request.input.some(message => message.role === "system" &&
      message.content.includes('api.craft_item("minecraft:crafting_table", null)'))).toBe(true);
    expect(request.input.some(message => message.role === "system" &&
      message.content.includes("Recheck the cell after the measured mining receipt"))).toBe(true);
    const craftOnly = buildCompanionResidentProviderRequest({ ...f.menu,
      profile: "construction", build_reference, capabilities: ["craft"] });
    expect(craftOnly.input.some(message => message.role === "system" &&
      message.content.includes("Counts are recipe requirements."))).toBe(true);
    expect(craftOnly.input.some(message => message.role === "system" &&
      message.content.includes('api.craft_item("minecraft:crafting_table", null)'))).toBe(false);
    expect(craftOnly.input.some(message => message.role === "system" &&
      message.content.includes("Recheck the cell after the measured mining receipt"))).toBe(false);
  });

  it.each([
    ["responses_action_contract_not_current", "responses_action_contract_not_current"],
    ["unexpected provider detail", "provider_http_error"],
  ])("reports only an allowlisted broker error (%s)", async (error, reason) => {
    const f = fixture();
    const result = await requestCompanionResidentProgram({
      ...f, loadVerifiedSource: async () => f.snapshot(), now: () => now,
      signal: new AbortController().signal,
      transport: async () => Response.json({ error }, { status: 409 }),
    });
    expect(result).toEqual({ admitted: false, reason });
    expect(f.programs.inspect().program).toBeNull();
  });

  it.each([
    "inspecting_inventory_before_transfer",
    "function step(api, checkpoint) { return api.inventory(",
  ])("rejects a non-executable program before admission (%s)", async source => {
    const f = fixture();
    const transport = vi.fn(async () => Response.json({ ...providerAnswer,
      output: [{ type: "message", role: "assistant", status: "completed",
        content: [{ type: "output_text",
          text: JSON.stringify({ source, rationale_code: "inspect_inventory" }) }] }] }));
    const loadVerifiedSource = vi.fn(async () => f.snapshot());
    const result = await requestCompanionResidentProgram({
      ...f, loadVerifiedSource, transport, now: () => now,
      signal: new AbortController().signal,
    });
    expect(result).toEqual({ admitted: false, reason: "provider_output_invalid" });
    expect(loadVerifiedSource).toHaveBeenCalledOnce();
    expect(f.programs.inspect().program).toBeNull();
    expect(f.programs.inspect().pending).toBeNull();
  });

  it("admits only a current reviewed task with a separate Responses release", async () => {
    const f = fixture();
    const transport = vi.fn<Parameters<typeof requestCompanionResidentProgram>[0]["transport"]>(async () =>
      new Response(JSON.stringify(providerAnswer), { status: 200 }));
    const common = { session: f.session, programs: f.programs,
      review: f.review, setupStore: f.setupStore,
      transport, signal: new AbortController().signal,
      now: () => now };
    expect(await requestCompanionResidentProgram({ ...common,
      loadVerifiedSource: async () => ({ ...f.snapshot(),
        responsesReleaseCurrent: false }) })).toMatchObject({
      admitted: false, reason: "resident_responses_player_release_required" });
    expect(transport).not.toHaveBeenCalled();
    expect(await requestCompanionResidentProgram({ ...common,
      loadVerifiedSource: async () => f.snapshot() })).toEqual({
      admitted: true, reason: "program_admitted" });
    expect(f.programs.inspect().program?.source)
      .toBe("function step(api) { api.follow(); }");
  });

  it.each([
    ["companion_source_observation_stale", "companion_source_observation_stale"],
    ["companion_region_room_forbidden", "companion_region_room_forbidden"],
    ["companion_region_source_forbidden", "companion_region_source_forbidden"],
    ["companion_region_source_unavailable", "companion_region_source_unavailable"],
    ["companion_region_probe_invalid", "companion_region_probe_invalid"],
    ["companion_region_probe_stale", "companion_region_probe_stale"],
    ["companion_region_probe_unavailable", "companion_region_probe_unavailable"],
    ["companion_region_probe_pending", "companion_region_probe_pending"],
    ["resident_region_room_account_changed", "resident_region_room_account_changed"],
    ["resident_construction_observation_too_large", "resident_construction_observation_too_large"],
    ["resident_source_credential_not_current", "resident_source_credential_not_current"],
    ["resident_movement_snapshot_not_current", "resident_movement_snapshot_not_current"],
    ["unexpected upstream detail", "protected_evidence_unavailable"],
  ])("reports only fixed evidence diagnostics before provider use", async (message, reason) => {
    const f = fixture();
    const transport = vi.fn();
    const result = await requestCompanionResidentProgram({
      session: f.session, programs: f.programs, review: f.review,
      setupStore: f.setupStore, transport, signal: new AbortController().signal,
      now: () => now,
      loadVerifiedSource: async () => { throw new Error(message); },
    });
    expect(result).toEqual({ admitted: false, reason });
    expect(transport).not.toHaveBeenCalled();
  });

  it("reacquires transient terrain evidence around only one model call", async () => {
    const f = fixture(true);
    const transport = vi.fn(async () => Response.json(providerAnswer));
    const loadVerifiedSource = vi.fn<() => Promise<ReturnType<typeof f.snapshot>>>()
      .mockRejectedValueOnce(new Error("companion_source_observation_stale"))
      .mockResolvedValueOnce(f.snapshot())
      .mockRejectedValueOnce(new Error("companion_region_probe_stale"))
      .mockResolvedValueOnce(f.snapshot());
    await expect(requestCompanionResidentProgram({
      ...f, transport, loadVerifiedSource, now: () => now,
      signal: f.session.effectSignal(),
    })).resolves.toEqual({ admitted: true, reason: "program_admitted" });
    expect(loadVerifiedSource).toHaveBeenCalledTimes(4);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("does not retry denied terrain evidence in the same model attempt", async () => {
    const f = fixture(true);
    const transport = vi.fn(async () => Response.json(providerAnswer));
    const loadVerifiedSource = vi.fn<() => Promise<ReturnType<typeof f.snapshot>>>()
      .mockResolvedValueOnce(f.snapshot())
      .mockRejectedValueOnce(new Error("companion_region_source_forbidden"));
    await expect(requestCompanionResidentProgram({
      ...f, transport, loadVerifiedSource, now: () => now,
      signal: f.session.effectSignal(),
    })).resolves.toEqual({ admitted: false, reason: "companion_region_source_forbidden" });
    expect(loadVerifiedSource).toHaveBeenCalledTimes(2);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(f.programs.inspect().program).toBeNull();
  });

  it("discards a model reply when Stop arrives before an evidence retry", async () => {
    const f = fixture(true);
    const transport = vi.fn(async () => Response.json(providerAnswer));
    const loadVerifiedSource = vi.fn<() => Promise<ReturnType<typeof f.snapshot>>>()
      .mockResolvedValueOnce(f.snapshot())
      .mockImplementationOnce(async () => {
        f.session.stop();
        throw new Error("companion_region_probe_stale");
      });
    await expect(requestCompanionResidentProgram({
      ...f, transport, loadVerifiedSource, now: () => now,
      signal: f.session.effectSignal(),
    })).resolves.toEqual({ admitted: false, reason: "model_cancelled" });
    expect(loadVerifiedSource).toHaveBeenCalledTimes(2);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(f.programs.inspect().program).toBeNull();
  });

  it("requires the exact durable owner clarification in the provider menu", async () => {
    const f = fixture();
    f.session.setTaskWaiting("route_unknown", now,
      "Which path should I take?");
    f.session.resumeWaitingTask({ id: "task:first", generation: 1,
      revision: 2 }, now, "Use the bridge to the north.");
    const menu = { ...f.menu, task_revision: 3 };
    const transport = vi.fn<Parameters<typeof requestCompanionResidentProgram>[0]["transport"]>(async () =>
      new Response(JSON.stringify(providerAnswer), { status: 200 }));
    const common = { session: f.session, programs: f.programs,
      review: f.review, setupStore: f.setupStore,
      transport, signal: f.session.effectSignal(), now: () => now };
    expect(await requestCompanionResidentProgram({ ...common,
      loadVerifiedSource: async () => ({ ...f.snapshot(), menu }) }))
      .toMatchObject({ admitted: false,
        reason: "model_menu_outside_review" });
    expect(transport).not.toHaveBeenCalled();
    expect(await requestCompanionResidentProgram({ ...common,
      loadVerifiedSource: async () => ({ ...f.snapshot(), menu: {
        ...menu, clarifications: f.session.inspect().active_task
          ?.clarification_history } }) })).toMatchObject({ admitted: true });
    expect(transport.mock.calls[0][0].clarifications).toEqual([{
      question: "Which path should I take?",
      answer: "Use the bridge to the north.", task_revision: 2 }]);
  });

  it("does not admit a late answer after Stop", async () => {
    const f = fixture();
    let release!: (response: Response) => void;
    const delayed = new Promise<Response>(resolve => { release = resolve; });
    const transport = vi.fn<Parameters<typeof requestCompanionResidentProgram>[0]["transport"]>(async () => delayed);
    const pending = requestCompanionResidentProgram({
      session: f.session, programs: f.programs,
      review: f.review, setupStore: f.setupStore,
      loadVerifiedSource: async () => f.snapshot(), transport,
      signal: f.session.effectSignal(), now: () => now });
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    f.session.stop();
    release(new Response(JSON.stringify(providerAnswer)));
    expect((await pending).admitted).toBe(false);
    expect(f.programs.inspect().program).toBeNull();
  });

  it("rejects a model answer after terrain changes or release expires", async () => {
    const transport = vi.fn<Parameters<typeof requestCompanionResidentProgram>[0]["transport"]>(async () =>
      new Response(JSON.stringify(providerAnswer), { status: 200 }));
    for (const changed of ["evidence", "release"] as const) {
      const f = fixture();
      let reads = 0;
      const result = await requestCompanionResidentProgram({
        session: f.session, programs: f.programs,
        review: f.review, setupStore: f.setupStore,
        loadVerifiedSource: async () => {
          reads++;
          const snapshot = f.snapshot();
          return reads === 2 ? { ...snapshot,
            dependencyRevision: changed === "evidence" ? 2 : 1,
            responsesReleaseCurrent: changed !== "release" } : snapshot;
        }, transport, signal: new AbortController().signal,
        now: () => now });
      expect(result).toEqual({ admitted: false,
        reason: "model_dependencies_changed" });
      expect(f.programs.inspect().program).toBeNull();
      expect(f.programs.inspect().pending).toBeNull();
    }
  });

  it.each(["program", "chest action"])("uses the exact resident allowance for a %s while Codex is idle", async kind => {
    const chest = kind === "chest action";
    const f = fixture(false, chest);
    const ownerProfileId = "profile:owner-test";
    const ownerSessionId =
      "account_session:11111111-1111-4111-8111-111111111111";
    const requestId = f.review.requestId;
    const hash = "a".repeat(64);
    const row = {
      request_id: requestId, profile_ref: ownerProfileId, connection_kind: "personal_stdio",
      installation_ref: "device:test", executable_sha256: hash,
      package_sha256: hash, review_revision: hash, status: "approved",
      approval: { reviewedRevision: hash, expiresAtMs: now.getTime() + 3_600_000 },
      facts: [{ stepId: "task_presence", state: "satisfied",
        observedAtMs: now.getTime() - 20_000, validUntilMs: now.getTime() - 15_000 }],
      scopes: [f.review.scope, { branch: "responses_session", provider: "openai",
        payer: "own_key", max_provider_cost_micros: 100_000, duration_seconds: 3_600 }],
    };
    const approval = {
      requestId, profileRef: ownerProfileId, deviceRef: row.installation_ref,
      executableSha256: hash, packageSha256: hash, nowMs: now.getTime(),
      expectedConnectionKind: "personal_stdio" as const,
      body: { ok: true, requests: [row] },
    };
    expect(approvedContractResponsesSession(approval)).toBeNull();
    const validate = vi.fn(async (id: string, session: string, use?: "resident_program") =>
      id === requestId && session === ownerSessionId &&
      approvedContractResponsesSession({ ...approval, use }) !== null);
    const source = "function step(api) { /*" + " notes".repeat(200) + " */ api.follow(); }";
    const calls: unknown[] = [];
    const providerFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/input_tokens")) return new Response(JSON.stringify({
        object: "response.input_tokens", input_tokens: 100 }));
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push(body);
      return Response.json({ ...providerAnswer,
        model: f.menu.model, service_tier: "default",
        usage: { input_tokens: 100, output_tokens: 50 },
        output: [{ type: "message", role: "assistant", status: "completed",
          content: [{ type: "output_text",
            text: JSON.stringify(chest ? { action: "withdraw" }
              : { source, rationale_code: "follow_owner" }) }] }] });
    });
    const broker = await startDesktopProviderCredentialBroker({
      keyring: { activeKey: randomBytes(32).toString("base64url"), retiredKeys: [] },
      resolveOpenAiApiKey: async () => "native-test-key",
      validateContractResponsesGrant: validate,
      fetchImpl: providerFetch as typeof fetch,
    });
    try {
      const transport = createDesktopBrokerCompanionResidentProgramTransport({
        ownerProfileId, contractRequestId: f.review.requestId,
        brokerOrigin: broker.origin, brokerToken: broker.token });
      expect((await transport({ ...f.menu,
        signal: new AbortController().signal })).status).toBe(409);
      const requesterRef = (await import(
        "../../../../../shared/helix-responses-action-requester"))
        .responsesActionRequesterForProfile(ownerProfileId);
      const rate = { revision: "resident-test-rate", model: f.menu.model,
        serviceTier: "default" as const,
        inputMicrosPerMillion: 1_000_000,
        outputMicrosPerMillion: 4_000_000,
        maxInputTokens: 10_000, maxOutputTokens: 8_192,
        verifiedUntilMs: Date.now() + 120_000 };
      expect(broker.authorizeResponsesActionSession({ requesterRef,
        ownerSessionId, model: f.menu.model, lifetimeMs: 60_000,
        maxCalls: 1, costLimit: { maximumMicros: 100_000, rate },
        contractRequestId: f.review.requestId })).toBe(true);
      const mismatch = createDesktopBrokerCompanionResidentProgramTransport({
        ownerProfileId, contractRequestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        brokerOrigin: broker.origin, brokerToken: broker.token });
      const request = { ...f.menu, signal: new AbortController().signal };
      expect((await mismatch(request)).status).toBe(409);
      expect(providerFetch).not.toHaveBeenCalled();
      if (chest) {
        const selected = await requestCompanionResidentChestAction({
          ...f, token: f.session.captureTaskToken(now), transport, now: () => now,
          loadTurn: async () => ({ ...f.snapshot(), turn: f.menu.chest_turn! }),
        });
        expect(selected).toEqual({ action: "withdraw" });
        expect(calls[0]).toMatchObject({ text: { format: {
          name: "helix_companion_chest_action", schema: { properties: {
            action: { enum: ["withdraw", "approach_source", "pause"] },
          } },
        } } });
      } else {
        const result = await requestCompanionResidentProgram({
          ...f, transport, loadVerifiedSource: async () => f.snapshot(),
          signal: request.signal, now: () => now });
        expect(result).toEqual({ admitted: true, reason: "program_admitted" });
        expect(f.programs.inspect().program?.source).toBe(source);
      }
      expect((await transport(request)).status).toBe(409);
      expect(validate).toHaveBeenCalledWith(requestId, ownerSessionId, "resident_program");
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ tools: [], store: false,
        max_output_tokens: chest ? 256 : 8_192 });
    } finally { await broker.close(); }
  });

  it("drops a resident request cancelled while the native broker resolves its key", async () => {
    const f = fixture();
    let releaseKey!: (value: string) => void;
    const key = new Promise<string>(resolve => { releaseKey = resolve; });
    const resolver = vi.fn(async () => key);
    const providerFetch = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify(providerAnswer)));
    const broker = await startDesktopProviderCredentialBroker({
      keyring: { activeKey: randomBytes(32).toString("base64url"),
        retiredKeys: [] },
      resolveOpenAiApiKey: resolver,
      validateContractResponsesGrant: async () => true,
      fetchImpl: providerFetch as typeof fetch,
    });
    try {
      const ownerProfileId = "profile:owner-test";
      const ownerSessionId =
        "account_session:11111111-1111-4111-8111-111111111111";
      const requesterRef = (await import(
        "../../../../../shared/helix-responses-action-requester"))
        .responsesActionRequesterForProfile(ownerProfileId);
      const rate = { revision: "resident-test-rate", model: f.menu.model,
        serviceTier: "default" as const,
        inputMicrosPerMillion: 1_000_000,
        outputMicrosPerMillion: 4_000_000,
        maxInputTokens: 10_000, maxOutputTokens: 8_192,
        verifiedUntilMs: Date.now() + 120_000 };
      expect(broker.authorizeResponsesActionSession({ requesterRef,
        ownerSessionId, model: f.menu.model, lifetimeMs: 60_000,
        maxCalls: 1, costLimit: { maximumMicros: 100_000, rate },
        contractRequestId: f.review.requestId })).toBe(true);
      const controller = new AbortController();
      const transport = createDesktopBrokerCompanionResidentProgramTransport({
        ownerProfileId, contractRequestId: f.review.requestId,
        brokerOrigin: broker.origin, brokerToken: broker.token });
      const pending = transport({ ...f.menu, signal: controller.signal });
      await vi.waitFor(() => expect(resolver).toHaveBeenCalledTimes(1));
      controller.abort();
      await expect(pending).rejects.toThrow();
      releaseKey("native-test-key");
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(providerFetch.mock.calls.filter(([url]) =>
        url === "https://api.openai.com/v1/responses")).toHaveLength(0);
    } finally { await broker.close(); }
  });
});


describe("resident chest action deadlines", () => {
  const chestReply = () => Response.json({
    ...providerAnswer,
    output: [{ ...providerAnswer.output[0],
      content: [{ type: "output_text", text: JSON.stringify({ action: "withdraw" }) }] }],
  });

  const chestRequest = () => {
    const f = fixture(false, true);
    return {
      ...f,
      token: f.session.captureTaskToken(now),
      now: () => now,
      loadTurn: vi.fn(async () => ({ ...f.snapshot(), turn: f.menu.chest_turn! })),
      transport: vi.fn(async () => chestReply()),
    };
  };

  beforeEach(() => {
    vi.useFakeTimers();
    // Node's native AbortSignal.timeout uses a clock Vitest does not replace.
    vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("Deadline elapsed", "TimeoutError")), ms);
      return controller.signal;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("admits one reply when the two fresh evidence reads exceed the old shared deadline", async () => {
    const request = chestRequest();
    const read = request.loadTurn.getMockImplementation()!;
    request.loadTurn.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 18_000));
      return read();
    });
    const decision = requestCompanionResidentChestAction(request);
    await vi.advanceTimersByTimeAsync(36_000);
    await expect(decision).resolves.toEqual({ action: "withdraw" });
    expect(request.loadTurn).toHaveBeenCalledTimes(2);
    expect(request.transport).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["read", "protected_evidence_read_timeout", 0],
    ["provider", "model_response_timeout", 1],
    ["recheck", "protected_evidence_recheck_timeout", 1],
  ] as const)("holds on the %s deadline with a precise reason", async (phase, reason, calls) => {
    const request = chestRequest();
    const never = new Promise<never>(() => {});
    if (phase === "read") request.loadTurn.mockReturnValueOnce(never);
    if (phase === "provider") request.transport.mockReturnValueOnce(never);
    if (phase === "recheck") request.loadTurn
      .mockImplementationOnce(request.loadTurn.getMockImplementation()!)
      .mockReturnValueOnce(never);

    const decision = requestCompanionResidentChestAction(request);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(decision).resolves.toEqual({ reason });
    expect(request.transport).toHaveBeenCalledTimes(calls);
  });

  it("discards the paid choice immediately if Stop arrives during the evidence recheck", async () => {
    const request = chestRequest();
    let finishRead!: (snapshot: Awaited<ReturnType<typeof request.loadTurn>>) => void;
    request.loadTurn.mockImplementationOnce(request.loadTurn.getMockImplementation()!)
      .mockReturnValueOnce(new Promise(resolve => { finishRead = resolve; }));
    const decision = requestCompanionResidentChestAction(request);
    await vi.advanceTimersByTimeAsync(0);
    expect(request.loadTurn).toHaveBeenCalledTimes(2);

    request.session.stop();
    await expect(decision).resolves.toEqual({ reason: "model_cancelled" });
    finishRead({ ...request.snapshot(), turn: request.menu.chest_turn! });
    expect(request.transport).toHaveBeenCalledTimes(1);
  });

  it("rejects the paid choice if the actor is no longer within the source approach", async () => {
    const request = chestRequest();
    request.loadTurn.mockImplementationOnce(request.loadTurn.getMockImplementation()!)
      .mockResolvedValueOnce({ ...request.snapshot(),
        turn: { ...request.menu.chest_turn!, at_source_approach: false,
          available_actions: ["approach_source", "pause"] } });
    await expect(requestCompanionResidentChestAction(request))
      .resolves.toEqual({ reason: "model_dependencies_changed" });
    expect(request.transport).toHaveBeenCalledTimes(1);
  });
});
