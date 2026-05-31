import test from "node:test";
import assert from "node:assert/strict";
import { describePopupState } from "../../apps/extension/popup/state.js";

test("popup state helper returns browser connected when daemon and extension are authenticated", () => {
  const state = describePopupState({
    status: "authenticated",
    paired: true,
    origin: "http://127.0.0.1:18080",
    permissions: ["read"],
    emergencyStop: false,
  });

  assert.deepEqual(state, {
    level: "ready",
    title: "Browser assistant is ready",
    detail: "LocalBridge is ready for browser control.",
    connectionControlAction: "disconnect",
    connectionControlLabel: "Pause connection",
    trustedMode: true,
    siteNotice: "",
  });
});

test("popup state helper treats trusted mode as ready without site approval", () => {
  assert.deepEqual(
    describePopupState({
      status: "authenticated",
      paired: true,
      origin: "http://127.0.0.1:18080",
      permissions: [],
      trustedMode: true,
    }),
    {
      level: "ready",
      title: "Browser assistant is ready",
      detail: "LocalBridge is ready for browser control.",
      connectionControlAction: "disconnect",
      connectionControlLabel: "Pause connection",
      trustedMode: true,
      siteNotice: "",
    },
  );
});

test("popup state helper shows site permission notice in restricted mode", () => {
  assert.deepEqual(
    describePopupState({
      status: "authenticated",
      paired: true,
      origin: "http://127.0.0.1:18080",
      permissions: [],
      trustedMode: false,
    }),
    {
      level: "ready",
      title: "Browser assistant is ready",
      detail: "LocalBridge is ready for browser control.",
      connectionControlAction: "disconnect",
      connectionControlLabel: "Pause connection",
      trustedMode: false,
      siteNotice: "Approve this site before browser control.",
    },
  );
});

test("popup state helper identifies connection-health states", () => {
  assert.deepEqual(describePopupState({ status: "disconnected", paired: true }), {
    level: "disconnected",
    title: "Browser disconnected",
    detail: "Waiting for the local daemon.",
    connectionControlAction: null,
    connectionControlLabel: "",
    siteNotice: "",
  });
  assert.deepEqual(describePopupState({ status: "auth_failed", paired: true }), {
    level: "disconnected",
    title: "Browser disconnected",
    detail: "Waiting for LocalBridge agent activity to pair this browser.",
    connectionControlAction: "reconnect",
    connectionControlLabel: "Retry connection",
    siteNotice: "",
  });
  assert.deepEqual(describePopupState({ status: "connecting", paired: false, autoPairingOpen: true }), {
    level: "connecting",
    title: "Connecting browser...",
    detail: "Automatic pairing is open. Keep LocalBridge active while this browser connects.",
    connectionControlAction: null,
    connectionControlLabel: "",
    siteNotice: "",
  });
  assert.deepEqual(describePopupState({ status: "waiting_for_pairing", paired: false }), {
    level: "disconnected",
    title: "Waiting for pairing",
    detail: "Run localbridge bootstrap --agent local-agent, or trigger a local agent command.",
    connectionControlAction: "reconnect",
    connectionControlLabel: "Retry connection",
    siteNotice: "",
  });
  assert.deepEqual(describePopupState({ status: "authenticated", paired: false }), {
    level: "ready",
    title: "Browser assistant is ready",
    detail: "LocalBridge is ready for browser control.",
    connectionControlAction: "disconnect",
    connectionControlLabel: "Pause connection",
    trustedMode: true,
    siteNotice: "",
  });
  assert.deepEqual(describePopupState({ status: "connecting", paired: true }), {
    level: "connecting",
    title: "Connecting browser...",
    detail: "LocalBridge is connecting in the background.",
    connectionControlAction: null,
    connectionControlLabel: "",
    siteNotice: "",
  });
  assert.deepEqual(describePopupState({ status: "manual_disconnected", paired: true }), {
    level: "disconnected",
    title: "Browser disconnected",
    detail: "Automatic reconnect is paused.",
    connectionControlAction: "reconnect",
    connectionControlLabel: "Resume connection",
    siteNotice: "",
  });
  assert.deepEqual(describePopupState({ status: "authenticated", paired: true, emergencyStop: true }), {
    level: "stopped",
    title: "Emergency stop active",
    detail: "Browser control is paused until you resume.",
    connectionControlAction: "resume",
    connectionControlLabel: "Resume",
    siteNotice: "",
  });
});
