import crypto from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  assertAccount: vi.fn(), inspectTrust: vi.fn(), inspectSelection: vi.fn(),
  identityFor: vi.fn(), discoverOwnerNode: vi.fn(), reserveOwnerNode: vi.fn(), operation: vi.fn(),
  readHostedMinecraftContext: vi.fn(),
}));
vi.mock("../native-room-runtime", () => ({
  assertNativeSharedRoomAccount: mocks.assertAccount,
  getNativeSharedLiveRoomConnection: () => ({ identityFor: mocks.identityFor,
    discoverOwnerNode: mocks.discoverOwnerNode,
    reserveOwnerNode: mocks.reserveOwnerNode,
    readHostedMinecraftContext: mocks.readHostedMinecraftContext }),
}));
vi.mock("../../helix-account/installed-security-store", () => ({
  installedSecurityStore: { inspectFullHarnessTrust: mocks.inspectTrust },
}));
vi.mock("../native-room-mission-store", () => ({
  nativeRoomMissionStore: { inspect: mocks.inspectSelection },
}));

import { withCurrentPairedDiscordRoom } from "../discord-paired-task";

const roomId = "shared_realtime_room:ce03ad8e-d0cb-4d73-8324-94b069f8e8c8";
const account = { profileId: "owner-profile", sessionId: "active-session" };
const task = { profileRef: account.profileId, authenticatedMcpClientRef: "client",
  clientSessionRef: "client-session", clientContinuationRef: "exact-task",
  bindingId: "binding", bindingEpoch: 1, helixConversationId: "chat",
  missionId: null, runId: null };
const attachment = { attachment_ref: "room_owner_attachment:11111111-2222-4333-8444-555555555555",
  revision: 1, node_ref: `room_node:sha256:${"a".repeat(64)}`, status: "reserved",
  expires_at: new Date(Date.now() + 600_000).toISOString(),
  local_task_verified: false, dispatch_authority: false };
const selection = { selection_ref: "native_room_selection:55555555-5555-4555-8555-555555555555",
  revision: 1 };
const deviceRef = `installation:${crypto.createHash("sha256").update("device-one").digest("hex")}`;

beforeEach(() => {
  vi.stubEnv("HELIX_DESKTOP_DEVICE_ID", "device-one");
  Object.values(mocks).forEach(mock => mock.mockReset());
  mocks.assertAccount.mockResolvedValue(undefined);
  mocks.inspectTrust.mockResolvedValue({ trusted: true });
  mocks.identityFor.mockReturnValue({ authority: "https://casimirbot.com", connectionRef: "connection-one" });
  mocks.discoverOwnerNode.mockResolvedValue({ attachment });
  mocks.inspectSelection.mockResolvedValue({ ...selection, status: "selected",
    owner_profile_id: account.profileId, attachment,
    payload: { profileId: account.profileId, sessionId: account.sessionId, deviceRef,
      authority: "https://casimirbot.com", roomId, connectionRef: "connection-one", task } });
  mocks.operation.mockResolvedValue({ requests: [] });
});
afterEach(() => vi.unstubAllEnvs());

it("admits only the current exact selected task and room attachment", async () => {
  const verifyTask = vi.fn(async () => undefined);
  const result = await withCurrentPairedDiscordRoom({ account, roomId, task,
    verifyTask, operation: mocks.operation });
  expect(result).toEqual({ requests: [] });
  expect(verifyTask).toHaveBeenCalledTimes(2);
  expect(mocks.operation).toHaveBeenCalledTimes(1);
});

it("accepts a current personal device grant without borrowing developer trust", async () => {
  mocks.inspectTrust.mockResolvedValue({ trusted: false });
  const verifyPersonalDeviceGrant = vi.fn(async (deviceId: string) =>
    deviceId === "device-one");
  const result = await withCurrentPairedDiscordRoom({ account, roomId, task,
    verifyTask: async () => undefined, verifyPersonalDeviceGrant,
    operation: mocks.operation, postReadVerify: true });
  expect(result).toEqual({ requests: [] });
  expect(verifyPersonalDeviceGrant).toHaveBeenCalledTimes(2);
  expect(mocks.inspectTrust).not.toHaveBeenCalled();

  verifyPersonalDeviceGrant.mockResolvedValue(false);
  await expect(withCurrentPairedDiscordRoom({ account, roomId, task,
    verifyTask: async () => undefined, verifyPersonalDeviceGrant,
    operation: mocks.operation })).rejects.toMatchObject({
      code: "hosted_room_device_trust_changed" });
  expect(mocks.operation).toHaveBeenCalledTimes(1);
});

it("refuses a different selected task before reading the domain", async () => {
  mocks.inspectSelection.mockResolvedValueOnce({ status: "selected", attachment,
    payload: { sessionId: account.sessionId, connectionRef: "connection-one",
      task: { ...task, clientContinuationRef: "other-task" } } });
  await expect(withCurrentPairedDiscordRoom({ account, roomId, task,
    verifyTask: async () => undefined, operation: mocks.operation }))
    .rejects.toMatchObject({ code: "discord_paired_task_selection_required" });
  expect(mocks.operation).not.toHaveBeenCalled();
});

it("keeps the exact task selected when its signed node renews the short room reservation", async () => {
  mocks.discoverOwnerNode.mockResolvedValueOnce({ attachment: {
    ...attachment, attachment_ref: "room_owner_attachment:22222222-2222-4222-8222-222222222222",
    revision: 2 } });
  await expect(withCurrentPairedDiscordRoom({ account, roomId, task,
    verifyTask: async () => undefined, operation: mocks.operation }))
    .resolves.toEqual({ requests: [] });
  expect(mocks.operation).toHaveBeenCalledOnce();
});

it("refuses a replaced owner node before public delivery", async () => {
  mocks.discoverOwnerNode.mockResolvedValueOnce({ attachment: {
    ...attachment, revision: 2, node_ref: `room_node:sha256:${"b".repeat(64)}` } });
  await expect(withCurrentPairedDiscordRoom({ account, roomId, task,
    verifyTask: async () => undefined, operation: mocks.operation }))
    .rejects.toMatchObject({ code: "discord_paired_task_attachment_changed" });
  expect(mocks.operation).not.toHaveBeenCalled();
});

it("renews an expired same-node reservation before the protected read", async () => {
  const expired = { ...attachment, revision: 2,
    expires_at: new Date(Date.now() - 1_000).toISOString() };
  const renewed = { ...attachment, revision: 3,
    attachment_ref: "room_owner_attachment:33333333-3333-4333-8333-333333333333" };
  mocks.discoverOwnerNode.mockResolvedValueOnce({ attachment: expired })
    .mockResolvedValue({ attachment: renewed });
  mocks.reserveOwnerNode.mockResolvedValue({ attachment: renewed });
  await expect(withCurrentPairedDiscordRoom({ account, roomId, task,
    verifyTask: async () => undefined, renewReservation: true,
    operation: mocks.operation }))
    .resolves.toEqual({ requests: [] });
  expect(mocks.reserveOwnerNode).toHaveBeenCalledWith(account, roomId, 2,
    expect.stringMatching(/^task-node-renew:/u));
  expect(mocks.operation).toHaveBeenCalledOnce();
});

it("does not renew a revoked room reservation", async () => {
  mocks.discoverOwnerNode.mockResolvedValueOnce({ attachment: {
    ...attachment, status: "revoked", expires_at: new Date(Date.now() - 1_000).toISOString() } });
  await expect(withCurrentPairedDiscordRoom({ account, roomId, task,
    verifyTask: async () => undefined, renewReservation: true,
    operation: mocks.operation }))
    .rejects.toMatchObject({ code: "discord_paired_task_attachment_changed" });
  expect(mocks.reserveOwnerNode).not.toHaveBeenCalled();
  expect(mocks.operation).not.toHaveBeenCalled();
});

it("rechecks the exact task after renewal and withholds the protected read if it changes", async () => {
  const expired = { ...attachment, expires_at: new Date(Date.now() - 1_000).toISOString() };
  const renewed = { ...attachment, revision: 2,
    attachment_ref: "room_owner_attachment:33333333-3333-4333-8333-333333333333" };
  mocks.discoverOwnerNode.mockResolvedValueOnce({ attachment: expired })
    .mockResolvedValue({ attachment: renewed });
  mocks.reserveOwnerNode.mockImplementationOnce(async () => {
    mocks.inspectSelection.mockResolvedValue({ ...selection, status: "selected",
      owner_profile_id: account.profileId, attachment,
      payload: { profileId: account.profileId, sessionId: account.sessionId, deviceRef,
        authority: "https://casimirbot.com", roomId, connectionRef: "connection-one",
        task: { ...task, clientContinuationRef: "other-task" } } });
    return { attachment: renewed };
  });
  await expect(withCurrentPairedDiscordRoom({ account, roomId, task,
    verifyTask: async () => undefined, renewReservation: true,
    operation: mocks.operation }))
    .rejects.toMatchObject({ code: "discord_paired_task_selection_required" });
  expect(mocks.operation).not.toHaveBeenCalled();
});

it("does not read through an unconfirmed renewal response", async () => {
  mocks.discoverOwnerNode.mockResolvedValue({ attachment: {
    ...attachment, expires_at: new Date(Date.now() - 1_000).toISOString() } });
  mocks.reserveOwnerNode.mockRejectedValueOnce(new Error("reservation response lost"));
  await expect(withCurrentPairedDiscordRoom({ account, roomId, task,
    verifyTask: async () => undefined, renewReservation: true,
    operation: mocks.operation })).rejects.toThrow("reservation response lost");
  expect(mocks.reserveOwnerNode).toHaveBeenCalledOnce();
  expect(mocks.operation).not.toHaveBeenCalled();
});

it("preserves an unexpired reservation and its outstanding handoff claims", async () => {
  mocks.discoverOwnerNode.mockResolvedValue({ attachment: {
    ...attachment, expires_at: new Date(Date.now() + 30_000).toISOString() } });
  await expect(withCurrentPairedDiscordRoom({ account, roomId, task,
    verifyTask: async () => undefined, renewReservation: true,
    operation: mocks.operation })).resolves.toEqual({ requests: [] });
  expect(mocks.reserveOwnerNode).not.toHaveBeenCalled();
  expect(mocks.operation).toHaveBeenCalledOnce();
});

it("keeps a read-only operation free of reservation renewal", async () => {
  mocks.discoverOwnerNode.mockResolvedValueOnce({ attachment: {
    ...attachment, expires_at: new Date(Date.now() - 1_000).toISOString() } });
  await expect(withCurrentPairedDiscordRoom({ account, roomId, task,
    verifyTask: async () => undefined, operation: mocks.operation }))
    .rejects.toMatchObject({ code: "discord_paired_task_attachment_changed" });
  expect(mocks.reserveOwnerNode).not.toHaveBeenCalled();
  expect(mocks.operation).not.toHaveBeenCalled();
});

it("discards an in-flight read when the same node rotates its reservation", async () => {
  const renewed = { ...attachment,
    attachment_ref: "room_owner_attachment:22222222-2222-4222-8222-222222222222",
    revision: 2 };
  mocks.discoverOwnerNode.mockResolvedValueOnce({ attachment })
    .mockResolvedValueOnce({ attachment: renewed });
  await expect(withCurrentPairedDiscordRoom({ account, roomId, task,
    verifyTask: async () => undefined, postReadVerify: true,
    operation: mocks.operation }))
    .rejects.toMatchObject({ code: "discord_paired_task_selection_changed" });
  expect(mocks.operation).toHaveBeenCalledOnce();
});

it("reads hosted Minecraft context only after the selected exact task and room pass", async () => {
  const bindingId = "source_binding:current";
  const receipt = { available: true, room_id: roomId, binding_id: bindingId,
    context: { summary: "A measured position", observed_at_ms: Date.now() } };
  mocks.readHostedMinecraftContext.mockResolvedValue(receipt);
  const read = () => withCurrentPairedDiscordRoom({ account, roomId, task,
    postReadVerify: true,
    verifyTask: async () => undefined,
    operation: connection => connection.readHostedMinecraftContext(account, roomId, bindingId) });
  await expect(read()).resolves.toEqual(receipt);
  expect(mocks.readHostedMinecraftContext).toHaveBeenCalledWith(account, roomId, bindingId);

  mocks.readHostedMinecraftContext.mockClear();
  mocks.inspectSelection.mockResolvedValueOnce({ status: "selected", attachment,
    payload: { sessionId: account.sessionId, connectionRef: "connection-one",
      task: { ...task, clientContinuationRef: "another-task" } } });
  await expect(read()).rejects.toMatchObject({ code: "discord_paired_task_selection_required" });
  expect(mocks.readHostedMinecraftContext).not.toHaveBeenCalled();

  mocks.inspectTrust.mockResolvedValueOnce({ trusted: false });
  await expect(read()).rejects.toMatchObject({ code: "hosted_room_device_trust_changed" });
  expect(mocks.readHostedMinecraftContext).not.toHaveBeenCalled();

  mocks.readHostedMinecraftContext.mockImplementationOnce(async () => {
    mocks.inspectSelection.mockResolvedValue({ status: "selected", attachment,
      payload: { sessionId: account.sessionId, connectionRef: "connection-one",
        task: { ...task, clientContinuationRef: "another-task" } } });
    return receipt;
  });
  await expect(read()).rejects.toMatchObject({ code: "discord_paired_task_selection_required" });
  expect(mocks.readHostedMinecraftContext).toHaveBeenCalledTimes(1);
});

it("discards an in-flight room read after the same task is reselected", async () => {
  const receipt = { available: true, room_id: roomId,
    binding_id: "source_binding:current" };
  mocks.readHostedMinecraftContext.mockImplementationOnce(async () => {
    mocks.inspectSelection.mockResolvedValue({ ...selection, revision: 2,
      status: "selected", owner_profile_id: account.profileId, attachment,
      payload: { profileId: account.profileId, sessionId: account.sessionId,
        deviceRef, authority: "https://casimirbot.com", roomId,
        connectionRef: "connection-one", task } });
    return receipt;
  });
  await expect(withCurrentPairedDiscordRoom({ account, roomId, task,
    postReadVerify: true, verifyTask: async () => undefined,
    operation: connection => connection.readHostedMinecraftContext(account,
      roomId, "source_binding:current") }))
    .rejects.toMatchObject({ code: "discord_paired_task_selection_changed" });
  expect(mocks.readHostedMinecraftContext).toHaveBeenCalledOnce();
});
