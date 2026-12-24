import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isDesktopPersonalWorkstationPresentationAllowed,
  isDesktopSetupContractDiscordStreamReadAllowed,
  isDesktopWorkstationPresentationAllowed,
  startDesktopMcpTunnelTransitionBroker,
  type DesktopMcpTunnelTransitionBroker,
} from "../../apps/desktop/src/mcp-tunnel-transition-broker";
import { createDesktopPersonalWorkstationPresenterFromEnvironment } from
  "../services/local-supervisor/desktop-mcp-tunnel-transition-broker-client";
import { createDesktopSetupContractPersonalDiscordStreamReaderFromEnvironment } from
  "../services/local-supervisor/desktop-mcp-tunnel-transition-broker-client";
import { desktopPersonalMcpInstallationId } from
  "../../apps/desktop/src/device-identity";

const TOKEN = "A".repeat(43);
const ACCOUNT_SESSION_ID = "account_session:12345678-abcd-4321-abcd-123456789012";
const PERSONAL_DEVICE_ID = `desktop_device_${"A".repeat(22)}`;
const PERSONAL_INSTALLATION_ID = desktopPersonalMcpInstallationId(PERSONAL_DEVICE_ID);

describe("desktop MCP tunnel transition broker presentation", () => {
  let broker: DesktopMcpTunnelTransitionBroker | null = null;

  afterEach(async () => {
    await broker?.close();
    broker = null;
  });

  it("admits ordinary registered panels while protecting the owner-only trust target", () => {
    expect(isDesktopWorkstationPresentationAllowed("user", {
      panelId: "connections-billing-security",
    })).toBe(true);
    expect(isDesktopWorkstationPresentationAllowed("user", {
      panelId: "star-watcher",
    })).toBe(true);
    expect(isDesktopWorkstationPresentationAllowed("user", {
      panelId: "helix-noise-gens",
    })).toBe(true);
    expect(isDesktopWorkstationPresentationAllowed("developer", {
      panelId: "helix-noise-gens",
    })).toBe(true);
    expect(isDesktopWorkstationPresentationAllowed("user", {
      panelId: "agent-access", targetId: "full-harness-trust",
    })).toBe(false);
    expect(isDesktopWorkstationPresentationAllowed("developer", {
      panelId: "agent-access", targetId: "full-harness-trust",
    })).toBe(true);
    expect(isDesktopWorkstationPresentationAllowed("developer", {
      panelId: "unregistered-panel",
    })).toBe(false);
  });

  it("binds personal presentation to the selected user and installation", () => {
    const account = { accountType: "user" as const, profileId: "auth0:owner|123" };
    const installation = {
      deviceId: PERSONAL_DEVICE_ID, installationId: PERSONAL_INSTALLATION_ID,
    };
    const request = {
      schema: "casimir_desktop_personal_workstation_present_request/1" as const,
      presentationRequestRef: "workstation_present_request:personal-1234",
      profileId: account.profileId, ...installation,
      panelId: "agent-access",
      controlId: "workstation.panel.agent-access.durable-task-pairing.approve-exact-task",
    };
    expect(isDesktopPersonalWorkstationPresentationAllowed(account, installation, request)).toBe(true);
    const contractRequest = { ...request, controlId: undefined,
      targetId: "setup-contract-review:ad033920-f0ed-4766-bd4b-4013cad9ab7a" };
    const preview={...contractRequest,panelId:"project-window-preview",targetId:"window-preview-result"};
    expect(isDesktopPersonalWorkstationPresentationAllowed(account,installation,preview)).toBe(true);
    expect(isDesktopPersonalWorkstationPresentationAllowed(account,installation,{...preview,targetId:"other-target"})).toBe(false);
    expect(isDesktopPersonalWorkstationPresentationAllowed(account,installation,{...preview,deviceId:"other"})).toBe(false);
    expect(isDesktopPersonalWorkstationPresentationAllowed(
      account, installation, contractRequest)).toBe(true);
    expect(isDesktopPersonalWorkstationPresentationAllowed(
      account, installation, { ...contractRequest, targetId: "setup-contract-review:other" }))
      .toBe(false);
    expect(isDesktopPersonalWorkstationPresentationAllowed(
      account, installation, { ...contractRequest, controlId: request.controlId }))
      .toBe(false);
    for (const denied of [
      { account: { ...account, profileId: "auth0:other|456" }, installation, request },
      { account: { ...account, accountType: "developer" as const }, installation, request },
      { account, installation: { ...installation, deviceId: `desktop_device_${"B".repeat(22)}` }, request },
      { account, installation, request: { ...request, panelId: "helix-noise-gens" } },
      { account, installation, request: { ...request, controlId: "workstation.panel.docs-viewer.open" } },
      { account, installation, request: { ...request, panelId: "image-lens",
        controlId: "workstation.panel.image-lens.image-lens-panel.realtime-texture-pack" } },
    ]) expect(isDesktopPersonalWorkstationPresentationAllowed(
      denied.account, denied.installation, denied.request,
    )).toBe(false);
  });

  it("routes personal presentation through the authenticated bounded broker", async () => {
    const onPersonalPresent = vi.fn(async () => ({
      presentReceiptRef: "desktop_present_receipt:personal-1234",
    }));
    broker = await startDesktopMcpTunnelTransitionBroker({
      token: TOKEN, onTransition: vi.fn(), onPresent: vi.fn(), onPersonalPresent,
    });
    const presenter = createDesktopPersonalWorkstationPresenterFromEnvironment({
      profileId: "auth0:owner|123",
      deviceId: PERSONAL_DEVICE_ID,
      installationId: PERSONAL_INSTALLATION_ID,
    }, {
      HELIX_DESKTOP_MCP_TRANSITION_BROKER_ORIGIN: broker.origin,
      HELIX_DESKTOP_MCP_TRANSITION_BROKER_TOKEN: TOKEN,
    })!;
    expect(await presenter({
      presentationRequestRef: "workstation_present_request:personal-1234",
      panelId: "agent-access",
      controlId: "workstation.panel.agent-access.durable-task-pairing.approve-exact-task",
    })).toEqual({ accepted: true });
    expect(onPersonalPresent).toHaveBeenCalledWith(expect.objectContaining({
      profileId: "auth0:owner|123", deviceId: PERSONAL_DEVICE_ID,
      installationId: PERSONAL_INSTALLATION_ID, panelId: "agent-access",
    }));
    expect(await presenter({
      presentationRequestRef: "setup-contract:ad033920-f0ed-4766-bd4b-4013cad9ab7a",
      panelId: "agent-access",
      targetId: "setup-contract-review:ad033920-f0ed-4766-bd4b-4013cad9ab7a",
    })).toEqual({ accepted: true });
    expect(onPersonalPresent).toHaveBeenLastCalledWith(expect.objectContaining({
      targetId: "setup-contract-review:ad033920-f0ed-4766-bd4b-4013cad9ab7a",
    }));
    const invalid = await fetch(`${broker.origin}/v1/personal-mcp/present`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        schema: "casimir_desktop_personal_workstation_present_request/1",
        presentationRequestRef: "workstation_present_request:personal-5678",
        profileId: "auth0:owner|123", deviceId: PERSONAL_DEVICE_ID,
        installationId: PERSONAL_INSTALLATION_ID, panelId: "unregistered-panel",
        controlId: "workstation.panel.unregistered-panel.open",
      }),
    });
    expect(invalid.status).toBe(400);
    const ambiguous = await fetch(`${broker.origin}/v1/personal-mcp/present`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ schema: "casimir_desktop_personal_workstation_present_request/1",
        presentationRequestRef: "setup-contract:ad033920-f0ed-4766-bd4b-4013cad9ab7a",
        profileId: "auth0:owner|123", deviceId: PERSONAL_DEVICE_ID,
        installationId: PERSONAL_INSTALLATION_ID, panelId: "agent-access",
        targetId: "setup-contract-review:ad033920-f0ed-4766-bd4b-4013cad9ab7a",
        controlId: "workstation.panel.agent-access.durable-task-pairing.approve-exact-task",
      }),
    });
    expect(ambiguous.status).toBe(400);
    expect(onPersonalPresent).toHaveBeenCalledTimes(2);
  });

  it("returns only an authenticated active-profile decision for personal MCP", async () => {
    const onPersonalMcpProfileCheck = vi.fn(async (profileId: string) =>
      profileId === "auth0:owner|123");
    broker = await startDesktopMcpTunnelTransitionBroker({
      token: TOKEN, onPersonalMcpProfileCheck, onPresent: vi.fn(), onTransition: vi.fn(),
    });
    const check = (profileId: string, authorization = `Bearer ${TOKEN}`) => fetch(
      `${broker!.origin}/v1/personal-mcp/active-profile`, {
        method: "POST",
        headers: { Authorization: authorization, "Content-Type": "application/json" },
        body: JSON.stringify({ schema: "casimir_personal_mcp_profile_check/1", profileId }),
      });
    expect((await check("auth0:owner|123", "")).status).toBe(401);
    const active = await check("auth0:owner|123");
    expect(active.status).toBe(200);
    expect(await active.json()).toEqual({
      schema: "casimir_desktop_mcp_tunnel_transition_broker/1",
      ok: true, active: true, credential_included: false,
    });
    const switched = await check("auth0:other|456");
    expect((await switched.json()).active).toBe(false);
    expect((await check("bad profile")).status).toBe(400);
    expect(onPersonalMcpProfileCheck).toHaveBeenCalledTimes(2);
  });

  it("denies personal MCP profile checks when native authority is not installed", async () => {
    broker = await startDesktopMcpTunnelTransitionBroker({
      token: TOKEN, onPresent: vi.fn(), onTransition: vi.fn(),
    });
    const response = await fetch(`${broker.origin}/v1/personal-mcp/active-profile`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        schema: "casimir_personal_mcp_profile_check/1", profileId: "auth0:owner|123",
      }),
    });
    expect(response.status).toBe(200);
    expect((await response.json()).active).toBe(false);
  });

  it("binds personal Discord inspection to the ordinary owner and exact session", async () => {
    const sessionId = "discord_session:11111111-1111-4111-8111-111111111111";
    const request = { schema: "casimir_setup_contract_discord_stream_read/1" as const,
      profileId: "auth0:owner|123", accountSessionId: `personal_mcp_grant:${"a".repeat(64)}`,
      deviceId: PERSONAL_DEVICE_ID, sessionId };
    const account = { accountType: "user" as const,
      profileId: request.profileId, sessionId: "account_session:owner" };
    expect(isDesktopSetupContractDiscordStreamReadAllowed(
      account, PERSONAL_DEVICE_ID, request, request.accountSessionId)).toBe(true);
    expect(isDesktopSetupContractDiscordStreamReadAllowed(
      { ...account, accountType: "developer" }, PERSONAL_DEVICE_ID,
      request, request.accountSessionId)).toBe(false);
    expect(isDesktopSetupContractDiscordStreamReadAllowed(
      account, PERSONAL_DEVICE_ID, { ...request, sessionId: "discord_session:other" },
      request.accountSessionId)).toBe(false);
    expect(isDesktopSetupContractDiscordStreamReadAllowed(
      account, PERSONAL_DEVICE_ID, request, null)).toBe(false);
    const state = { schema: "helix.discord_stream_state.v1",
      room_id: "discord_personal_stream:11111111-1111-4111-8111-111111111111",
      destination: { guild_id: "123456789012345678",
        channel_id: "223456789012345678" }, active: true, revision: 1,
      device_ref: `desktop:${"a".repeat(64)}`,
      selection: { mode: "selected", source_refs: [
        "codex-thread:11111111-1111-4111-8111-111111111111"] },
      approval_expires_at: "2026-10-25T00:00:00.000Z",
      approval_duration_hours: 1, approval_destination_matches_current: true,
      last_delivery: null, private_note: "never disclose" };
    const onSetupContractDiscordStreamRead = vi.fn(async () => state);
    broker = await startDesktopMcpTunnelTransitionBroker({ token: TOKEN,
      onPresent: vi.fn(), onTransition: vi.fn(), onSetupContractDiscordStreamRead });
    const call = (body: Record<string, unknown>, token = TOKEN) => fetch(
      `${broker!.origin}/v1/setup-contract/discord-stream`, { method: "POST",
        headers: { Authorization: `Bearer ${token}`,
          "Content-Type": "application/json" }, body: JSON.stringify(body) });
    expect((await call(request, "bad")).status).toBe(401);
    expect((await call({ ...request, sessionId: "discord_session:other" })).status)
      .toBe(400);
    const read = await call(request);
    expect(read.status).toBe(200);
    const body = await read.json();
    expect(body.state).toMatchObject({ room_id: state.room_id,
      destination: state.destination, last_delivery: null });
    expect(JSON.stringify(body)).not.toContain("never disclose");
    const client = createDesktopSetupContractPersonalDiscordStreamReaderFromEnvironment({
      HELIX_DESKTOP_MCP_TRANSITION_BROKER_ORIGIN: broker.origin,
      HELIX_DESKTOP_MCP_TRANSITION_BROKER_TOKEN: TOKEN,
    });
    expect(client).toBeDefined();
    expect(await client!({ profileRef: request.profileId,
      accountSessionId: request.accountSessionId, deviceRef: request.deviceId,
      sessionId })).toMatchObject({ room_id: state.room_id });
    onSetupContractDiscordStreamRead.mockResolvedValueOnce({ ...state,
      room_id: "discord_personal_stream:22222222-2222-4222-8222-222222222222" });
    expect((await call(request)).status).toBe(409);
  });

  it("returns only an authenticated exact-installation decision", async () => {
    const expected = { profileId: "auth0:owner|123",
      sessionId: ACCOUNT_SESSION_ID, deviceId: PERSONAL_DEVICE_ID,
      installationId: PERSONAL_INSTALLATION_ID };
    const onPersonalMcpInstallationCheck = vi.fn(async (request) =>
      JSON.stringify(request) === JSON.stringify(expected));
    broker = await startDesktopMcpTunnelTransitionBroker({ token: TOKEN,
      onPersonalMcpInstallationCheck, onPresent: vi.fn(), onTransition: vi.fn() });
    const check = (body: Record<string, unknown>, authorization = `Bearer ${TOKEN}`) => fetch(
      `${broker!.origin}/v1/personal-mcp/active-installation`, {
        method: "POST",
        headers: { Authorization: authorization, "Content-Type": "application/json" },
        body: JSON.stringify({ schema: "casimir_personal_mcp_installation_check/1", ...body }),
      });
    expect((await check(expected, "")).status).toBe(401);
    const active = await check(expected);
    expect(await active.json()).toEqual({
      schema: "casimir_desktop_mcp_tunnel_transition_broker/1",
      ok: true, active: true, credential_included: false,
    });
    expect((await (await check({ ...expected, deviceId: `desktop_device_${"B".repeat(22)}` }))
      .json()).active).toBe(false);
    expect((await check({ ...expected, installationId: "bad" })).status).toBe(400);
    expect(onPersonalMcpInstallationCheck).toHaveBeenCalledTimes(2);
  });

  it("admits a bounded presentation-only trust target", async () => {
    const onPresent = vi.fn(async () => ({
      presentReceiptRef: "desktop_present_receipt:12345678",
    }));
    broker = await startDesktopMcpTunnelTransitionBroker({
      token: TOKEN,
      onPresent,
      onTransition: vi.fn(),
    });

    const response = await fetch(`${broker.origin}/v1/present`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        schema: "casimir_desktop_workstation_present_request/2",
        presentationRequestRef: "desktop_tunnel_request:12345678",
        accountSessionId: ACCOUNT_SESSION_ID,
        panelId: "agent-access",
        targetId: "full-harness-trust",
      }),
    });

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      accepted: true,
      presentation_only: true,
      authority_granted: false,
      credential_included: false,
    });
    expect(onPresent).toHaveBeenCalledOnce();
  });

  it("routes a newly admitted registered panel to native policy revalidation", async () => {
    const onPresent = vi.fn(async () => ({
      presentReceiptRef: "desktop_present_receipt:registered-panel",
    }));
    broker = await startDesktopMcpTunnelTransitionBroker({
      token: TOKEN, onPresent, onTransition: vi.fn(),
    });
    const response = await fetch(`${broker.origin}/v1/present`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        schema: "casimir_desktop_workstation_present_request/2",
        presentationRequestRef: "workstation_present_request:registered-panel",
        accountSessionId: ACCOUNT_SESSION_ID,
        panelId: "connections-billing-security",
        targetId: "account-security",
      }),
    });
    expect(response.status).toBe(202);
    expect(onPresent).toHaveBeenCalledWith(expect.objectContaining({
      panelId: "connections-billing-security", targetId: "account-security",
    }));
  });

  it("admits one catalogued-control presentation target without a target id", async () => {
    const onPresent = vi.fn(async () => ({
      presentReceiptRef: "desktop_present_receipt:catalogued-control",
    }));
    broker = await startDesktopMcpTunnelTransitionBroker({
      token: TOKEN,
      onPresent,
      onTransition: vi.fn(),
    });

    const response = await fetch(`${broker.origin}/v1/present`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        schema: "casimir_desktop_workstation_present_request/2",
        presentationRequestRef: "workstation_present_request:12345678",
        accountSessionId: ACCOUNT_SESSION_ID,
        panelId: "agent-access",
        controlId:
          "workstation.panel.agent-access.agent-connection-setup.bind-current-helix-chat",
      }),
    });

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      accepted: true,
      presentation_only: true,
      authority_granted: false,
    });
    expect(onPresent).toHaveBeenCalledWith(
      expect.objectContaining({
        panelId: "agent-access",
        controlId:
          "workstation.panel.agent-access.agent-connection-setup.bind-current-helix-chat",
      }),
    );
  });

  it("admits a source-path catalogued control id without widening target ids", async () => {
    const onPresent = vi.fn(async () => ({
      presentReceiptRef: "desktop_present_receipt:source-path-control",
    }));
    broker = await startDesktopMcpTunnelTransitionBroker({
      token: TOKEN,
      onPresent,
      onTransition: vi.fn(),
    });
    const controlId =
      "workstation.panel.agent-access:client/src/components/agent-access/DurableTaskPairing.tsx:line:356:button:occurrence:0";
    const request = {
      schema: "casimir_desktop_workstation_present_request/2",
      presentationRequestRef: "workstation_present_request:source-path",
      accountSessionId: ACCOUNT_SESSION_ID,
      panelId: "agent-access",
    };
    const post = (body: object) => fetch(`${broker!.origin}/v1/present`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    const presented = await post({ ...request, controlId });
    expect(presented.status).toBe(202);
    expect(await presented.json()).toMatchObject({
      accepted: true,
      presentation_only: true,
      authority_granted: false,
    });
    expect(onPresent).toHaveBeenCalledWith(expect.objectContaining({ controlId }));

    const widenedTarget = await post({ ...request, targetId: "setup/step" });
    expect(widenedTarget.status).toBe(400);
    expect(onPresent).toHaveBeenCalledOnce();
  });

  it("rejects unauthorized and widened presentation requests", async () => {
    const onPresent = vi.fn();
    broker = await startDesktopMcpTunnelTransitionBroker({
      token: TOKEN,
      onPresent,
      onTransition: vi.fn(),
    });
    const body = {
      schema: "casimir_desktop_workstation_present_request/2",
      presentationRequestRef: "desktop_tunnel_request:12345678",
      accountSessionId: ACCOUNT_SESSION_ID,
      panelId: "minecraft-control",
      targetId: "full-harness-trust",
    };

    const unauthorized = await fetch(`${broker.origin}/v1/present`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const widened = await fetch(`${broker.origin}/v1/present`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    expect(unauthorized.status).toBe(401);
    expect(widened.status).toBe(400);
    expect(onPresent).not.toHaveBeenCalled();
  });
});
