const GROUP_COLORS = ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"];
const GENERIC_SESSIONS = new Set(["", "default", "task", "session", "localbridge"]);
const MAX_GROUP_TITLE = 32;

export function sanitizeGroupTitle(value) {
  const cleaned = String(value || "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_GROUP_TITLE)
    .trim();
  return cleaned || "LocalBridge Task";
}

export function deriveGroupTitle({ groupTitle, session, url } = {}) {
  if (groupTitle) {
    return sanitizeGroupTitle(groupTitle);
  }

  const sessionName = sanitizeGroupTitle(session || "");
  if (!GENERIC_SESSIONS.has(sessionName.toLowerCase())) {
    return sessionName;
  }

  return titleFromUrl(url) || "LocalBridge Task";
}

export function groupColorForSession(session) {
  const text = String(session || "default");
  let hash = 0;
  for (const char of text) {
    hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0;
  }
  return GROUP_COLORS[Math.abs(hash) % GROUP_COLORS.length];
}

export function createTaskGroupManager(chromeApi) {
  const sessions = new Map();

  async function prepareNavigate(args = {}, session) {
    if (!session) {
      return getActiveOrCreateTab(chromeApi);
    }

    const state = await getOrCreateState(args, session);
    let tab = null;
    if (!args.newTab) {
      tab = await firstLiveOwnedTab(state);
    }
    if (!tab) {
      tab = await chromeApi.tabs.create({ active: true, windowId: state.windowId });
      state.tabIds.add(Number(tab.id));
      state.windowId = Number(tab.windowId);
    }

    await ensureGroup(state, tab);
    return tab;
  }

  async function findTab(args = {}, session) {
    const tabs = await chromeApi.tabs.query({});
    const matcher = createTabMatcher(args);
    if (session && sessions.has(session)) {
      const state = sessions.get(session);
      const owned = tabs.find((tab) => state.tabIds.has(Number(tab.id)) && matcher(tab));
      if (owned) {
        return owned;
      }
    }
    return tabs.find(matcher) || null;
  }

  async function listTabs() {
    const tabs = await chromeApi.tabs.query({});
    return tabs.map((tab) => enrichTab(tab));
  }

  /**
   * @param {string | undefined} session
   * @param {(tabId: number) => Promise<void>} [detachTab]
   */
  async function closeSession(session, detachTab = async () => undefined) {
    const state = session ? sessions.get(session) : null;
    if (!state) {
      return { closed: 0, session: session || null };
    }

    const liveTabIds = [];
    for (const tabId of state.tabIds) {
      if (await tabExists(tabId)) {
        liveTabIds.push(tabId);
      }
    }

    for (const tabId of liveTabIds) {
      await detachTab(tabId);
    }
    if (liveTabIds.length > 0) {
      await chromeApi.tabs.remove(liveTabIds);
    }
    sessions.delete(session);
    return { closed: liveTabIds.length, session };
  }

  function getSessionInfo(session) {
    const state = sessions.get(session);
    if (!state) {
      return null;
    }
    return {
      session,
      groupId: state.groupId,
      title: state.title,
      color: state.color,
      tabIds: Array.from(state.tabIds),
    };
  }

  async function getOrCreateState(args, session) {
    const existing = sessions.get(session);
    if (existing) {
      return existing;
    }
    const title = deriveGroupTitle({ groupTitle: args.groupTitle, session, url: args.url || args.origin });
    const state = {
      groupId: null,
      windowId: undefined,
      title,
      color: groupColorForSession(session),
      tabIds: new Set(),
    };
    sessions.set(session, state);
    return state;
  }

  async function firstLiveOwnedTab(state) {
    for (const tabId of Array.from(state.tabIds)) {
      try {
        return await chromeApi.tabs.get(tabId);
      } catch {
        state.tabIds.delete(tabId);
      }
    }
    return null;
  }

  async function ensureGroup(state, tab) {
    let groupId = state.groupId;
    if (groupId !== null) {
      try {
        await chromeApi.tabGroups.get(groupId);
      } catch {
        groupId = null;
      }
    }

    const tabId = Number(tab.id);
    if (groupId === null) {
      groupId = await chromeApi.tabs.group({
        tabIds: [tabId],
        createProperties: { windowId: Number(tab.windowId) },
      });
    } else {
      groupId = await chromeApi.tabs.group({ tabIds: [tabId], groupId });
    }
    state.groupId = groupId;
    state.windowId = Number(tab.windowId);
    state.tabIds.add(tabId);
    await chromeApi.tabGroups.update(groupId, { title: state.title, color: state.color });
  }

  async function tabExists(tabId) {
    try {
      await chromeApi.tabs.get(tabId);
      return true;
    } catch {
      return false;
    }
  }

  function enrichTab(tab) {
    const stateEntry = Array.from(sessions.entries()).find(([, state]) => state.tabIds.has(Number(tab.id)));
    if (!stateEntry) {
      return { tab, session: null, groupTitle: null };
    }
    const [session, state] = stateEntry;
    return { tab, session, groupTitle: state.title };
  }

  return {
    prepareNavigate,
    findTab,
    listTabs,
    closeSession,
    getSessionInfo,
  };
}

async function getActiveOrCreateTab(chromeApi) {
  const [active] = await chromeApi.tabs.query({ active: true, currentWindow: true });
  return active || chromeApi.tabs.create({});
}

function createTabMatcher(args = {}) {
  const origin = args.origin ? safeOrigin(String(args.origin)) : null;
  return (tab) => {
    if (args.active && !tab.active) return false;
    if (args.url && tab.url === args.url) return true;
    if (origin && tab.url && safeOrigin(tab.url) === origin) return true;
    if (args.url && tab.url && sameHostname(tab.url, String(args.url))) return true;
    if (args.title && tab.title?.includes(String(args.title))) return true;
    return false;
  };
}

function sameHostname(left, right) {
  try {
    return new URL(left).hostname === new URL(right).hostname;
  } catch {
    return false;
  }
}

function titleFromUrl(value) {
  try {
    const host = new URL(String(value)).hostname.replace(/^www\./, "");
    const firstLabel = host.split(".").find(Boolean);
    if (!firstLabel) {
      return null;
    }
    return sanitizeGroupTitle(
      firstLabel
        .split(/[-_]/)
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(" "),
    );
  } catch {
    return null;
  }
}

function safeOrigin(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
}
