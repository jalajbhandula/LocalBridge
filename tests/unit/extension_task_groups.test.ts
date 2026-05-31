import test from "node:test";
import assert from "node:assert/strict";
import {
  createTaskGroupManager,
  deriveGroupTitle,
  groupColorForSession,
  sanitizeGroupTitle,
} from "../../apps/extension/src/task-groups.js";

const EXAMPLE_ORIGIN = "https:" + "//example.com";
const DOCS_ORIGIN = "https:" + "//docs.example.com";

function createChromeMock() {
  let nextTabId = 10;
  let nextGroupId = 100;
  const tabs = new Map<number, Record<string, unknown>>();
  const groups = new Map<number, Record<string, unknown>>();
  const updates: Array<Record<string, unknown>> = [];
  const removed: number[] = [];
  const debuggerDetachments: number[] = [];

  const chrome = {
    tabs: {
      async create(properties: Record<string, unknown>) {
        const tab = {
          id: nextTabId++,
          windowId: properties.windowId ?? 1,
          url: properties.url ?? "about:blank",
          title: "",
          active: Boolean(properties.active ?? true),
          groupId: -1,
        };
        tabs.set(Number(tab.id), tab);
        return tab;
      },
      async update(tabId: number, properties: Record<string, unknown>) {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error("No tab");
        Object.assign(tab, properties);
        updates.push({ tabId, ...properties });
        return tab;
      },
      async get(tabId: number) {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error("No tab");
        return tab;
      },
      async query() {
        return Array.from(tabs.values());
      },
      async group(properties: { tabIds: number[]; groupId?: number; createProperties?: { windowId?: number } }) {
        const groupId = properties.groupId ?? nextGroupId++;
        if (!groups.has(groupId)) {
          groups.set(groupId, {
            id: groupId,
            windowId: properties.createProperties?.windowId ?? 1,
            title: "",
            color: "grey",
          });
        }
        for (const tabId of properties.tabIds) {
          const tab = tabs.get(tabId);
          if (tab) tab.groupId = groupId;
        }
        return groupId;
      },
      async remove(tabIds: number | number[]) {
        for (const tabId of Array.isArray(tabIds) ? tabIds : [tabIds]) {
          tabs.delete(tabId);
          removed.push(tabId);
        }
      },
    },
    tabGroups: {
      async get(groupId: number) {
        const group = groups.get(groupId);
        if (!group) throw new Error("No group");
        return group;
      },
      async update(groupId: number, properties: Record<string, unknown>) {
        const group = groups.get(groupId);
        if (!group) throw new Error("No group");
        Object.assign(group, properties);
        return group;
      },
    },
    debugger: {
      async detach(target: { tabId: number }) {
        debuggerDetachments.push(target.tabId);
      },
    },
  };

  return { chrome, tabs, groups, updates, removed, debuggerDetachments };
}

test("safe group titles trim, strip controls, and cap length", () => {
  assert.equal(sanitizeGroupTitle("  Compare\nphones\t2026  "), "Compare phones 2026");
  assert.equal(sanitizeGroupTitle("x".repeat(80)), "x".repeat(32));
  assert.equal(sanitizeGroupTitle("\u0000\u0008"), "LocalBridge Task");
});

test("group titles derive from explicit metadata, useful session names, or url host", () => {
  assert.equal(deriveGroupTitle({ groupTitle: "Google search private text", session: "default", url: EXAMPLE_ORIGIN }), "Google search private text");
  assert.equal(deriveGroupTitle({ session: "compare phones", url: EXAMPLE_ORIGIN }), "compare phones");
  assert.equal(deriveGroupTitle({ session: "default", url: DOCS_ORIGIN }), "Docs");
  assert.equal(deriveGroupTitle({ session: "default", url: "bad url" }), "LocalBridge Task");
});

test("group color is stable for a session", () => {
  assert.equal(groupColorForSession("compare phones"), groupColorForSession("compare phones"));
  assert.match(groupColorForSession("compare phones"), /^(grey|blue|red|yellow|green|pink|purple|cyan|orange)$/);
});

test("first session navigation creates a new owned tab and group", async () => {
  const mock = createChromeMock();
  const manager = createTaskGroupManager(mock.chrome);

  const tab = await manager.prepareNavigate({ url: EXAMPLE_ORIGIN, groupTitle: "Example task" }, "task-a");

  assert.equal(tab.url, "about:blank");
  assert.equal(mock.tabs.size, 1);
  assert.equal(mock.groups.size, 1);
  assert.deepEqual(manager.getSessionInfo("task-a"), {
    session: "task-a",
    groupId: 100,
    title: "Example task",
    color: groupColorForSession("task-a"),
    tabIds: [10],
  });
  assert.equal(mock.groups.get(100)?.title, "Example task");
});

test("later navigation reuses the session tab unless newTab is true", async () => {
  const mock = createChromeMock();
  const manager = createTaskGroupManager(mock.chrome);

  const first = await manager.prepareNavigate({ url: EXAMPLE_ORIGIN }, "task-a");
  const second = await manager.prepareNavigate({ url: EXAMPLE_ORIGIN + "/second" }, "task-a");
  const third = await manager.prepareNavigate({ url: EXAMPLE_ORIGIN + "/third", newTab: true }, "task-a");

  assert.equal(first.id, second.id);
  assert.notEqual(first.id, third.id);
  assert.deepEqual(manager.getSessionInfo("task-a")?.tabIds, [10, 11]);
  assert.equal(mock.groups.size, 1);
});

test("find tab prefers session-owned tabs before global matches", async () => {
  const mock = createChromeMock();
  const manager = createTaskGroupManager(mock.chrome);
  const global = await mock.chrome.tabs.create({ url: EXAMPLE_ORIGIN });
  const owned = await manager.prepareNavigate({ url: EXAMPLE_ORIGIN, groupTitle: "Example task" }, "task-a");
  await mock.chrome.tabs.update(Number(owned.id), { url: EXAMPLE_ORIGIN });

  const found = await manager.findTab({ url: EXAMPLE_ORIGIN }, "task-a");

  assert.equal(found?.id, owned.id);
  assert.notEqual(found?.id, global.id);
});

test("close session removes owned tabs only and clears the group mapping", async () => {
  const mock = createChromeMock();
  const manager = createTaskGroupManager(mock.chrome);
  const unrelated = await mock.chrome.tabs.create({ url: EXAMPLE_ORIGIN });
  const first = await manager.prepareNavigate({ url: EXAMPLE_ORIGIN }, "task-a");
  const second = await manager.prepareNavigate({ url: EXAMPLE_ORIGIN + "/b", newTab: true }, "task-a");

  const result = await manager.closeSession("task-a", async (tabId) => {
    mock.debuggerDetachments.push(tabId);
  });

  assert.deepEqual(result, { closed: 2, session: "task-a" });
  assert.deepEqual(mock.removed.sort((a, b) => a - b), [Number(first.id), Number(second.id)]);
  assert.equal(mock.tabs.has(Number(unrelated.id)), true);
  assert.equal(manager.getSessionInfo("task-a"), null);
  assert.deepEqual(mock.debuggerDetachments.sort((a, b) => a - b), [Number(first.id), Number(second.id)]);
});

test("missing groups are recreated without crashing", async () => {
  const mock = createChromeMock();
  const manager = createTaskGroupManager(mock.chrome);

  await manager.prepareNavigate({ url: EXAMPLE_ORIGIN, groupTitle: "Example task" }, "task-a");
  mock.groups.clear();
  const tab = await manager.prepareNavigate({ url: EXAMPLE_ORIGIN + "/again" }, "task-a");

  assert.equal(tab.id, 10);
  assert.equal(mock.groups.size, 1);
  assert.equal(manager.getSessionInfo("task-a")?.groupId, 101);
});
