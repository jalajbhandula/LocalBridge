const INTERACTIVE_ROLES = new Set([
  "button",
  "checkbox",
  "combobox",
  "link",
  "listbox",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
  "treeitem",
]);

const MODIFIERS = {
  alt: { bit: 1, key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18 },
  ctrl: { bit: 2, key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17 },
  control: { bit: 2, key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17 },
  cmd: { bit: 4, key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91 },
  meta: { bit: 4, key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91 },
  shift: { bit: 8, key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 },
};

const SPECIAL_KEYS = {
  enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  esc: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  end: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
};

const PDF_PAPER_SIZES = {
  letter: [8.5, 11],
  legal: [8.5, 14],
  a4: [8.27, 11.69],
  a3: [11.69, 16.54],
  tabloid: [11, 17],
};

export function createElementRefStore() {
  const refs = new Map();
  let next = 1;
  return {
    reset() {
      refs.clear();
      next = 1;
    },
    add(entry) {
      const ref = `@e${next++}`;
      refs.set(ref, entry);
      return ref;
    },
    get(ref) {
      const key = String(ref || "").startsWith("@") ? String(ref) : `@${ref}`;
      return refs.get(key) || null;
    },
    isRef(value) {
      return /^@?e\d+$/.test(String(value || ""));
    },
  };
}

export function buildAccessibilitySnapshot(axNodes, refStore, tab = {}) {
  refStore.reset();
  const nodeById = new Map(axNodes.map((node) => [node.nodeId, node]));
  const nodes = [];

  function formatNode(node) {
    const role = axValue(node.role);
    const name = axValue(node.name);
    const value = axValue(node.value);
    const childItems = [];
    for (const childId of node.childIds || []) {
      const child = nodeById.get(childId);
      if (!child) continue;
      const formatted = formatNode(child);
      if (Array.isArray(formatted)) childItems.push(...formatted);
      else if (formatted) childItems.push(formatted);
    }

    const hasRole = role && role !== "none" && role !== "generic" && role !== "RootWebArea";
    if (!hasRole) {
      return childItems;
    }

    const item = { role };
    if (name) item.name = name;
    if (value) item.value = value;
    if (INTERACTIVE_ROLES.has(role) && Number.isInteger(node.backendDOMNodeId)) {
      item.ref = refStore.add({ backendDOMNodeId: node.backendDOMNodeId, role, name: name || "" });
      nodes.push({ ref: item.ref, role, name: name || "" });
    }
    if (childItems.length) {
      item.children = childItems;
    }
    return item;
  }

  const root = axNodes[0] ? formatNode(axNodes[0]) : [];
  return {
    url: tab.url || "",
    title: tab.title || "",
    tree: Array.isArray(root) ? root : [root],
    nodes,
  };
}

function axValue(value) {
  return typeof value?.value === "string" || typeof value?.value === "number" ? String(value.value) : "";
}

export function createFillFunctionDeclaration(value) {
  const serialized = JSON.stringify(String(value ?? ""));
  return `function() {
    const __target = this;
    const __value = ${serialized};
    __target.focus();
    if (__target.isContentEditable) {
      const __selection = window.getSelection();
      if (__selection) {
        const __range = document.createRange();
        __range.selectNodeContents(__target);
        __selection.removeAllRanges();
        __selection.addRange(__range);
      }
      let __inserted = false;
      try {
        __inserted = document.execCommand("insertText", false, __value);
      } catch (_) {
        __inserted = false;
      }
      if (!__inserted) {
        __target.textContent = __value;
        __target.dispatchEvent(new InputEvent("input", {
          inputType: "insertText",
          data: __value,
          bubbles: true,
        }));
      }
      return { success: true, tag: __target.tagName, mode: "contenteditable" };
    }
    let __nativeSetter = null;
    if (__target instanceof window.HTMLTextAreaElement) {
      __nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
    } else if (__target instanceof window.HTMLInputElement) {
      __nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    }
    if (__nativeSetter) {
      __nativeSetter.call(__target, __value);
    } else {
      __target.value = __value;
    }
    __target.dispatchEvent(new Event("input", { bubbles: true }));
    __target.dispatchEvent(new Event("change", { bubbles: true }));
    return { success: true, tag: __target.tagName, mode: "value" };
  }`;
}

export function resolveFillValue(args = {}) {
  if (Object.hasOwn(args, "text")) {
    return String(args.text ?? "");
  }
  if (Object.hasOwn(args, "value")) {
    return String(args.value ?? "");
  }
  return "";
}

export function isSensitiveFillTarget(metadata = {}) {
  const type = normalizedField(metadata.type);
  if (["password", "card", "payment"].includes(type)) {
    return true;
  }

  const haystack = [
    metadata.name,
    metadata.id,
    metadata.autocomplete,
    metadata.placeholder,
    metadata.ariaLabel,
    metadata.label,
  ].map(normalizedField).join(" ");

  return /\b(password|passcode|passwd|secret|token|otp|one ?time ?code|credit ?card|card ?number|cc-|cvc|cvv|security ?code|expiry|expiration|payment|ssn|social ?security)\b/.test(haystack);
}

export function isHighRiskClickTarget(metadata = {}) {
  const type = normalizedField(metadata.type);
  if (type === "submit") {
    return true;
  }

  const haystack = [
    metadata.text,
    metadata.name,
    metadata.id,
    metadata.ariaLabel,
    metadata.title,
    metadata.value,
  ].map(normalizedField).join(" ");

  return /\b(delete|remove|destroy|submit|confirm|pay|purchase|checkout|place order|transfer|send money|sign out|log out|logout|cancel subscription)\b/.test(haystack);
}

function normalizedField(value) {
  return String(value || "").toLowerCase().replace(/\s+/g, " ").trim();
}

export function createKeyEvents(keys, os = "mac", repeat = 1) {
  const segments = Array.isArray(keys) ? keys.map(String) : String(keys || "").trim().split(/\s+/);
  const count = Number.isInteger(Number(repeat)) ? Number(repeat) : 1;
  if (!segments.length || !segments[0]) {
    throw new Error("send_keys: keys is required");
  }
  if (count < 1 || count > 100) {
    throw new Error("send_keys: repeat must be an integer in [1, 100]");
  }

  const events = [];
  const platformModifier = os === "mac" ? MODIFIERS.cmd : MODIFIERS.ctrl;
  for (let index = 0; index < count; index++) {
    for (const segment of segments) {
      const parsed = parseKeySegment(segment, platformModifier);
      let currentModifiers = 0;
      for (const modifier of parsed.modifierKeys) {
        currentModifiers |= modifier.bit;
        events.push({ type: "keyDown", modifiers: currentModifiers, ...eventKey(modifier) });
      }
      const keySpec = shiftedKey(parsed.keySpec, Boolean(parsed.modifierBits & MODIFIERS.shift.bit));
      const text = (parsed.modifierBits & ~MODIFIERS.shift.bit) === 0 && keySpec.text ? { text: keySpec.text } : {};
      events.push({ type: "keyDown", modifiers: parsed.modifierBits, ...eventKey(keySpec), ...text, ...editingCommand(parsed, keySpec) });
      events.push({ type: "keyUp", modifiers: parsed.modifierBits, ...eventKey(keySpec) });
      for (let modifierIndex = parsed.modifierKeys.length - 1; modifierIndex >= 0; modifierIndex--) {
        const modifier = parsed.modifierKeys[modifierIndex];
        currentModifiers &= ~modifier.bit;
        events.push({ type: "keyUp", modifiers: currentModifiers, ...eventKey(modifier) });
      }
    }
  }
  return events;
}

function editingCommand(parsed, keySpec) {
  const primaryModifierBits = MODIFIERS.cmd.bit | MODIFIERS.ctrl.bit;
  const hasPrimaryModifier = Boolean(parsed.modifierBits & primaryModifierBits);
  const unsupportedModifiers = parsed.modifierBits & ~primaryModifierBits;
  if (hasPrimaryModifier && unsupportedModifiers === 0 && keySpec.key.toLowerCase() === "a") {
    return { commands: ["selectAll"] };
  }
  return {};
}

function parseKeySegment(segment, platformModifier) {
  const parts = String(segment).split("+").map((part) => part.trim()).filter(Boolean);
  if (!parts.length) {
    throw new Error("send_keys: empty segment");
  }
  let modifierBits = 0;
  const modifierKeys = [];
  for (const part of parts.slice(0, -1)) {
    const modifier = part.toLowerCase() === "mod" ? platformModifier : MODIFIERS[part.toLowerCase()];
    if (!modifier) {
      throw new Error(`send_keys: unknown modifier "${part}"`);
    }
    modifierBits |= modifier.bit;
    modifierKeys.push(modifier);
  }
  return { modifierBits, modifierKeys, keySpec: keySpec(parts[parts.length - 1]) };
}

function keySpec(key) {
  const normalized = String(key).toLowerCase();
  if (SPECIAL_KEYS[normalized]) return SPECIAL_KEYS[normalized];
  const functionKey = normalized.match(/^f(\d{1,2})$/);
  if (functionKey) {
    const number = Number(functionKey[1]);
    if (number >= 1 && number <= 12) {
      return { key: `F${number}`, code: `F${number}`, windowsVirtualKeyCode: 111 + number };
    }
  }
  if (/^[a-z]$/i.test(key)) {
    const upper = key.toUpperCase();
    return { key: key.toLowerCase(), code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0), text: key.toLowerCase() };
  }
  if (/^[0-9]$/.test(key)) {
    return { key, code: `Digit${key}`, windowsVirtualKeyCode: key.charCodeAt(0), text: key };
  }
  throw new Error(`send_keys: unknown key "${key}"`);
}

function shiftedKey(spec, shift) {
  if (!shift || spec.key.length !== 1 || !/^[a-z]$/.test(spec.key)) {
    return spec;
  }
  return { ...spec, key: spec.key.toUpperCase(), text: spec.text?.toUpperCase() };
}

function eventKey(spec) {
  return {
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
  };
}

export function clipFromBoxModel(boxModel) {
  const border = boxModel?.model?.border;
  if (!Array.isArray(border) || border.length < 8) {
    throw new Error("Element has no layout box");
  }
  const xs = [border[0], border[2], border[4], border[6]];
  const ys = [border[1], border[3], border[5], border[7]];
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  const width = Math.max(...xs) - x;
  const height = Math.max(...ys) - y;
  if (width <= 0 || height <= 0) {
    throw new Error(`Element has zero-size box (width=${width}, height=${height})`);
  }
  return { x, y, width, height, scale: 1 };
}

export function normalizePdfOptions(args = {}) {
  const paperKey = String(args.paper_format || args.paperFormat || "letter").toLowerCase();
  const [paperWidth, paperHeight] = PDF_PAPER_SIZES[paperKey] || PDF_PAPER_SIZES.letter;
  const scale = args.scale === undefined ? 1 : Number(args.scale);
  if (!Number.isFinite(scale) || scale < 0.1 || scale > 2.0) {
    throw new Error(`save_as_pdf: scale must be in [0.1, 2.0], got ${args.scale}`);
  }

  return {
    printBackground: args.print_background !== undefined
      ? Boolean(args.print_background)
      : args.printBackground !== false,
    landscape: Boolean(args.landscape),
    scale,
    paperWidth,
    paperHeight,
    preferCSSPageSize: true,
    requestedFileName: String(args.file_name || args.fileName || ""),
  };
}
