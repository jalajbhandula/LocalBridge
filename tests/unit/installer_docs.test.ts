import test from "node:test";
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";

test("installer script is present and supports safe install flags", async () => {
  const path = join(process.cwd(), "installer", "install.sh");
  await access(path);
  const source = await readFile(path, "utf8");

  for (const flag of ["--help", "--no-start", "--no-agent"]) {
    assert.equal(source.includes(flag), true);
  }
  assert.equal(source.includes("~/.localbridge/bin/localbridge"), true);
  assert.equal(source.includes("skills/localbridge/SKILL.md"), true);
  assert.equal(source.includes(".agents/skills/localbridge"), true);
});

test("agent instructions document API usage and privacy boundaries", async () => {
  const path = join(process.cwd(), "docs", "LOCALBRIDGE_AGENT.md");
  const source = await readFile(path, "utf8");

  assert.equal(source.includes("GET /health"), true);
  assert.equal(source.includes("POST /command"), true);
  assert.equal(source.includes("Trusted Mode Workflow"), true);
  assert.equal(source.includes("localbridge trust status"), true);
  assert.equal(source.includes("run normal browser commands directly"), true);
  assert.equal(source.includes("localbridge command --agent"), true);
  assert.equal(source.includes("localbridge review --agent"), true);
  assert.equal(source.includes("localbridge approve --agent"), true);
  assert.equal(source.includes("localbridge review-task --agent"), true);
  assert.equal(source.includes("localbridge approve-task --agent"), true);
  assert.equal(source.includes("Restricted Mode Task Approval"), true);
  assert.equal(source.includes("For every natural-language request on one site, review the whole low-risk task first"), false);
  assert.equal(source.includes("including one-step requests like opening a page"), false);
  assert.equal(source.includes("Use command confirmation for sensitive actions"), true);
  assert.equal(source.includes("localbridge review-capture --agent"), true);
  assert.equal(source.includes("localbridge approve-capture --agent"), true);
  assert.equal(source.includes("localbridge capture-site --agent"), true);
  assert.equal(source.includes("localbridge-captures"), true);
  assert.equal(source.includes("groupTitle"), true);
  assert.equal(source.includes("newTab"), true);
  assert.equal(source.includes("@e refs"), true);
  assert.equal(source.includes("contenteditable"), true);
  assert.equal(source.includes("Mod+A"), true);
  assert.equal(source.includes("element screenshot"), true);
  assert.equal(source.includes("compact LocalBridge replies"), true);
  assert.equal(source.includes("Keep security approvals explicit and readable"), true);
  assert.equal(source.includes("caveman-style"), false);
  assert.equal(source.includes("args.origin"), true);
  assert.equal(source.includes("Authorization: Bearer"), false);
  assert.equal(source.includes("localbridge pair --agent"), true);
  assert.equal(source.includes("remote AI provider context"), true);
  const forbidden = new RegExp(`\\b${String.fromCharCode(75, 105, 109, 105)}\\b`, "i");
  assert.equal(forbidden.test(source), false);
});

test("LocalBridge skill documents automatic daemon startup and safety stops", async () => {
  const path = join(process.cwd(), "skills", "localbridge", "SKILL.md");
  const source = await readFile(path, "utf8");

  assert.equal(source.includes("~/.localbridge/bin/localbridge status"), true);
  assert.equal(source.includes("~/.localbridge/bin/localbridge start"), true);
  assert.equal(source.includes("Trusted Mode Workflow"), true);
  assert.equal(source.includes("localbridge trust status"), true);
  assert.equal(source.includes("run normal browser commands directly"), true);
  assert.equal(source.includes("localbridge command --agent"), true);
  assert.equal(source.includes("localbridge review --agent"), true);
  assert.equal(source.includes("localbridge approve --agent"), true);
  assert.equal(source.includes("localbridge review-task --agent"), true);
  assert.equal(source.includes("localbridge approve-task --agent"), true);
  assert.equal(source.includes("Restricted Mode Task Approval"), true);
  assert.equal(source.includes("For every natural-language request on one site, review the whole low-risk task first"), false);
  assert.equal(source.includes("including one-step requests like opening a page"), false);
  assert.equal(source.includes("Use command confirmation for sensitive actions"), true);
  assert.equal(source.includes("localbridge review-capture --agent"), true);
  assert.equal(source.includes("localbridge approve-capture --agent"), true);
  assert.equal(source.includes("localbridge capture-site --agent"), true);
  assert.equal(source.includes("localbridge-captures"), true);
  assert.equal(source.includes("groupTitle"), true);
  assert.equal(source.includes("newTab"), true);
  assert.equal(source.includes("@e refs"), true);
  assert.equal(source.includes("contenteditable"), true);
  assert.equal(source.includes("Mod+A"), true);
  assert.equal(source.includes("element screenshot"), true);
  assert.equal(source.includes("compact LocalBridge replies"), true);
  assert.equal(source.includes("Keep security approvals explicit and readable"), true);
  assert.equal(source.includes("caveman-style"), false);
  assert.equal(source.includes('Reply "approve"'), true);
  assert.equal(source.includes("automatic pairing"), true);
  assert.equal(source.includes("Do not ask the user to paste pairing secrets"), true);
  assert.equal(source.includes("args.origin"), true);
  assert.equal(source.includes("ask the user"), true);
  const forbidden = new RegExp(`\\b${String.fromCharCode(75, 105, 109, 105)}\\b`, "i");
  assert.equal(forbidden.test(source), false);
});
