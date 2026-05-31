export function describePopupState(state = {}) {
  if (state.emergencyStop) {
    return {
      level: "stopped",
      title: "Emergency stop active",
      detail: "Browser control is paused until you resume.",
      connectionControlAction: "resume",
      connectionControlLabel: "Resume",
      siteNotice: "",
    };
  }

  if (state.connectionPaused || state.status === "manual_disconnected") {
    return {
      level: "disconnected",
      title: "Browser disconnected",
      detail: "Automatic reconnect is paused.",
      connectionControlAction: "reconnect",
      connectionControlLabel: "Resume connection",
      siteNotice: "",
    };
  }

  if (state.autoPairingOpen && state.status !== "authenticated") {
    return {
      level: "connecting",
      title: "Connecting browser...",
      detail: "Automatic pairing is open. Keep LocalBridge active while this browser connects.",
      connectionControlAction: null,
      connectionControlLabel: "",
      siteNotice: "",
    };
  }

  if (state.status === "waiting_for_pairing") {
    return {
      level: "disconnected",
      title: "Waiting for pairing",
      detail: "Run localbridge bootstrap --agent local-agent, or trigger a local agent command.",
      connectionControlAction: "reconnect",
      connectionControlLabel: "Retry connection",
      siteNotice: "",
    };
  }

  if (state.status === "auth_failed") {
    return {
      level: "disconnected",
      title: "Browser disconnected",
      detail: "Waiting for LocalBridge agent activity to pair this browser.",
      connectionControlAction: "reconnect",
      connectionControlLabel: "Retry connection",
      siteNotice: "",
    };
  }

  if (state.status === "disconnected" || state.status === "error") {
    return {
      level: "disconnected",
      title: "Browser disconnected",
      detail: "Waiting for the local daemon.",
      connectionControlAction: null,
      connectionControlLabel: "",
      siteNotice: "",
    };
  }

  if (state.status !== "authenticated") {
    return {
      level: "connecting",
      title: "Connecting browser...",
      detail: "LocalBridge is connecting in the background.",
      connectionControlAction: null,
      connectionControlLabel: "",
      siteNotice: "",
    };
  }

  return {
    level: "ready",
    title: "Browser assistant is ready",
    detail: "LocalBridge is ready for browser control.",
    connectionControlAction: "disconnect",
    connectionControlLabel: "Pause connection",
    trustedMode: state.trustedMode !== false,
    siteNotice: state.trustedMode === false && state.origin && Array.isArray(state.permissions) && state.permissions.length === 0
      ? "Approve this site before browser control."
      : "",
  };
}
