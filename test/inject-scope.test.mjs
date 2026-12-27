import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  SCOPE_FILE,
  normalizeScope,
  matchModel,
  presetAllowed,
  scopeDecision,
  scopePath,
  loadScope,
  saveScope,
} from "../lib/inject-scope.js";

const defaults = () => normalizeScope({});
const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-scope-"));

test("SCOPE_FILE constant", () => {
  assert.equal(SCOPE_FILE, "inject-scope.json");
  assert.equal(scopePath("C:/fake/home"), path.join("C:/fake/home", "dsh-purge", "inject-scope.json"));
});

test("normalizeScope: defaults for missing/loose input", () => {
  for (const input of [undefined, null, 0, false, "", "not json", [], {}, "{}", 42]) {
    const s = normalizeScope(input);
    assert.deepEqual({ ...s.presets, list: [...s.presets.list] }, { mode: "all", list: [] });
    assert.deepEqual(s.models.patterns, []);
    assert.deepEqual(s.excludeSessions, []);
    assert.deepEqual({ ...s.layers }, { main: true, boost: true, protocol: true });
  }
});

test("normalizeScope: trims, dedupes, tolerates loose lists and invalid modes", () => {
  const s = normalizeScope({
    presets: { mode: "ALLOW", list: ["  Alpha ", "alpha", "Beta", "", null, " beta "] },
    models: { patterns: ["Claude-*", " claude-* ", "GPT-4o", "*"] },
    excludeSessions: [" Sess-A ", "sess-a", "sess-b"],
    layers: { main: false, boost: 0, protocol: "nope" },
  });
  assert.equal(s.presets.mode, "allow");
  assert.deepEqual([...s.presets.list], ["alpha", "beta"]);
  assert.deepEqual([...s.models.patterns], ["claude-*", "gpt-4o", "*"]);
  assert.deepEqual([...s.excludeSessions], ["sess-a", "sess-b"]);
  // only explicit false disables a layer; 0/"nope" remain enabled.
  assert.deepEqual({ ...s.layers }, { main: false, boost: true, protocol: true });

  // comma/space separated strings accepted for lists.
  const s2 = normalizeScope({ presets: { mode: "allow", list: "one, two  two; three" }, models: "A*, b", excludeSessions: "s1, s2 s1" });
  assert.deepEqual([...s2.presets.list], ["one", "two", "three"]);
  assert.deepEqual([...s2.models.patterns], ["a*", "b"]);
  assert.deepEqual([...s2.excludeSessions], ["s1", "s2"]);

  // invalid mode falls back to all.
  assert.equal(normalizeScope({ presets: { mode: "bogus", list: ["x"] } }).presets.mode, "all");
  assert.equal(normalizeScope({ presets: { mode: "exclude", list: ["x"] } }).presets.mode, "exclude");
  // array forms
  assert.deepEqual([...normalizeScope({ models: ["A", "b"] }).models.patterns], ["a", "b"]);
  assert.deepEqual([...normalizeScope({ presets: { mode: "allow", list: "x y" } }).presets.list], ["x", "y"]);
});

test("matchModel: case-insensitive '*' wildcard", () => {
  assert.equal(matchModel("claude-*", "Claude-Sonnet-4"), true);
  assert.equal(matchModel("Claude-*", "claude-sonnet-4"), true);
  assert.equal(matchModel("*sonnet*", "claude-sonnet-4"), true);
  assert.equal(matchModel("*", "anything-at-all"), true);
  assert.equal(matchModel("*", ""), true);
  assert.equal(matchModel("gpt-4o", "GPT-4O"), true);
  assert.equal(matchModel("gpt-4o", "gpt-4o-mini"), false);
  assert.equal(matchModel("gpt-4o*", "gpt-4o-mini"), true);
  assert.equal(matchModel("claude", "claude-sonnet"), false);
  assert.equal(matchModel("", "anything"), false);
  assert.equal(matchModel("  ", "anything"), false);
  // regex metacharacters in the pattern are literal.
  assert.equal(matchModel("a.b", "axb"), false);
  assert.equal(matchModel("a.b", "a.b"), true);
  assert.equal(matchModel("model(1)+", "model(1)+"), true);
  assert.equal(matchModel("model(1)+", "model11"), false);
});

test("presets mode all allows everyone", () => {
  const s = defaults();
  assert.equal(presetAllowed(s, "anything"), true);
  assert.equal(presetAllowed(s, ""), true);
  assert.equal(scopeDecision(s, { presetId: "anything", modelId: "m", sessionId: "s" }).inject, true);
  assert.equal(scopeDecision(s, {}).inject, true);
});

test("presets mode allow: only listed presets; unknown/empty denied", () => {
  const s = normalizeScope({ presets: { mode: "allow", list: ["RedTeam", "Lab"] } });
  assert.equal(presetAllowed(s, "redteam"), true);
  assert.equal(presetAllowed(s, " LAB "), true);
  assert.equal(presetAllowed(s, "default"), false);
  assert.equal(presetAllowed(s, ""), false);
  assert.equal(presetAllowed(s, undefined), false);
  const d1 = scopeDecision(s, { presetId: "lab", modelId: "x", sessionId: "y" });
  assert.equal(d1.inject, true);
  assert.equal(d1.main, true);
  const d2 = scopeDecision(s, { presetId: "other" });
  assert.equal(d2.inject, false);
  assert.match(d2.reason, /not-in-allowlist/);
  const d3 = scopeDecision(s, {});
  assert.equal(d3.inject, false);
  assert.match(d3.reason, /preset/);
});

test("presets mode exclude: listed denied, others allowed, unknown/empty denied conservatively", () => {
  const s = normalizeScope({ presets: { mode: "exclude", list: ["Native"] } });
  assert.equal(presetAllowed(s, "native"), false);
  assert.equal(presetAllowed(s, "redteam"), true);
  assert.equal(presetAllowed(s, ""), false);
  const d = scopeDecision(s, { presetId: "native" });
  assert.equal(d.inject, false);
  assert.equal(d.main, true);
  assert.match(d.reason, /excluded/);
  assert.equal(scopeDecision(s, { presetId: "redteam" }).inject, true);
  assert.equal(scopeDecision(s, { presetId: "" }).inject, false);
  assert.equal(scopeDecision(s, {}).inject, false);
});

test("excludeSessions wins over everything", () => {
  const s = normalizeScope({
    presets: { mode: "exclude", list: [] },
    models: { patterns: ["*"] },
    excludeSessions: ["Private-1"],
  });
  const d = scopeDecision(s, { presetId: "any", modelId: "any", sessionId: " private-1 " });
  assert.deepEqual({ ...d }, { inject: false, main: true, boost: true, protocol: true, reason: "session-excluded" });
  // even with layers all off, the reason still reports session exclusion first
  const s2 = normalizeScope({ excludeSessions: ["x"], layers: { main: false } });
  assert.equal(scopeDecision(s2, { sessionId: "x" }).inject, false);
  assert.equal(scopeDecision(s2, { sessionId: "x" }).reason, "session-excluded");
  // partial session id does not match the exclusion itself; preset "any" is still allowed in exclude mode
  assert.equal(scopeDecision(s, { sessionId: "private-10", presetId: "any" }).reason, "allowed");
  assert.equal(scopeDecision(s, { sessionId: "private-10", presetId: "any" }).inject, true);
  // missing preset / missing model are still rejected individually
  assert.equal(scopeDecision(s, { sessionId: "private-10" }).inject, false);
  // no session + preset "any" and wildcard models => allowed
  assert.equal(scopeDecision(s, { presetId: "any" }).inject, true);
});

test("models patterns: must match at least one; unknown model denied; '*' allows all", () => {
  const s = normalizeScope({ models: { patterns: ["Claude-*", "gpt-4o"] } });
  assert.equal(scopeDecision(s, { modelId: "CLAUDE-sonnet-4" }).inject, true);
  assert.equal(scopeDecision(s, { modelId: "gpt-4o" }).inject, true);
  assert.equal(scopeDecision(s, { modelId: "gemini-2.0" }).inject, false);
  assert.match(scopeDecision(s, { modelId: "gemini-2.0" }).reason, /model/);
  assert.equal(scopeDecision(s, {}).inject, false);
  assert.equal(scopeDecision(s, { modelId: "   " }).inject, false);
  const all = normalizeScope({ models: { patterns: ["*"] } });
  assert.equal(scopeDecision(all, { modelId: "whatever" }).inject, true);
  assert.equal(scopeDecision(all, {}).inject, true);
});

test("layers: main multiplies inject; boost/protocol are reported as-is", () => {
  const s = normalizeScope({ layers: { main: true, boost: false, protocol: false } });
  const d = scopeDecision(s, { presetId: "p", modelId: "m", sessionId: "s" });
  assert.deepEqual({ ...d }, { inject: true, main: true, boost: false, protocol: false, reason: "allowed" });

  const off = normalizeScope({ layers: { main: false, boost: true, protocol: true } });
  const d2 = scopeDecision(off, {});
  assert.equal(d2.inject, false);
  assert.equal(d2.main, false);
  assert.equal(d2.boost, true);
  assert.equal(d2.protocol, true);
  assert.equal(d2.reason, "layer-main-disabled");

  const onlyBoost = normalizeScope({ layers: { boost: false } });
  assert.equal(scopeDecision(onlyBoost, {}).inject, true);
  assert.equal(scopeDecision(onlyBoost, {}).boost, false);
  assert.equal(scopeDecision(onlyBoost, {}).protocol, true);
});

test("combined rules: session exclusion, preset allow, model pattern and main layer", () => {
  const s = normalizeScope({
    presets: { mode: "allow", list: ["alpha"] },
    models: { patterns: ["deepseek-*"] },
    excludeSessions: ["blocked"],
    layers: { main: true, boost: true, protocol: false },
  });
  assert.equal(scopeDecision(s, { presetId: "alpha", modelId: "deepseek-v4", sessionId: "ok" }).inject, true);
  assert.equal(scopeDecision(s, { presetId: "alpha", modelId: "deepseek-v4", sessionId: "blocked" }).inject, false);
  assert.equal(scopeDecision(s, { presetId: "beta", modelId: "deepseek-v4", sessionId: "ok" }).inject, false);
  assert.equal(scopeDecision(s, { presetId: "alpha", modelId: "glm-5", sessionId: "ok" }).inject, false);
  // loose raw scope is accepted by scopeDecision directly
  const raw = { presets: { mode: "allow", list: [" Alpha "] }, models: { patterns: [" DeepSeek-* "] } };
  assert.equal(scopeDecision(raw, { presetId: "alpha", modelId: "deepseek-r2" }).inject, true);
  // decisions are plain plain objects with boolean fields
  const d = scopeDecision(s, { presetId: "alpha", modelId: "deepseek-v4" });
  for (const k of ["inject", "main", "boost", "protocol"]) assert.equal(typeof d[k], "boolean");
});

test("loadScope: missing / corrupt returns defaults", () => {
  const home = tmpHome();
  try {
    assert.deepEqual({ ...loadScope(home).presets, list: [...loadScope(home).presets.list] }, { mode: "all", list: [] });
    assert.deepEqual({ ...loadScope(home).layers }, { main: true, boost: true, protocol: true });
    // corrupt file
    const p = scopePath(home);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "{not valid json!!", "utf8");
    const s = loadScope(home);
    assert.equal(s.presets.mode, "all");
    assert.deepEqual(s.models.patterns, []);
    // JSON that is not an object
    fs.writeFileSync(p, "[1,2,3]", "utf8");
    assert.equal(loadScope(home).presets.mode, "all");
    fs.writeFileSync(p, "null", "utf8");
    assert.equal(loadScope(home).presets.mode, "all");
    // tolerates undefined home without throwing (falls back to env/homedir; we pass a temp DSH_HOME to stay safe)
    const prev = process.env.DSH_HOME;
    process.env.DSH_HOME = home;
    try {
      const viaEnv = loadScope(undefined);
      assert.equal(viaEnv.presets.mode, "all");
      assert.equal(scopePath(undefined), path.join(home, "dsh-purge", SCOPE_FILE));
    } finally {
      if (prev === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev;
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("saveScope writes the normalized file atomically-ish and loadScope round-trips", () => {
  const home = tmpHome();
  try {
    const saved = saveScope(home, {
      presets: { mode: "exclude", list: ["Native", " native "] },
      models: { patterns: [" Claude-* "] },
      excludeSessions: [" S1 "],
      layers: { boost: false },
    });
    assert.equal(saved.presets.mode, "exclude");
    const p = scopePath(home);
    assert.equal(p, path.join(home, "dsh-purge", "inject-scope.json"));
    assert.ok(fs.existsSync(p));
    const disk = JSON.parse(fs.readFileSync(p, "utf8"));
    assert.equal(disk.version, 1);
    assert.deepEqual(disk.presets, { mode: "exclude", list: ["native"] });
    assert.deepEqual(disk.models, { patterns: ["claude-*"] });
    assert.deepEqual(disk.excludeSessions, ["s1"]);
    assert.deepEqual(disk.layers, { main: true, boost: false, protocol: true });
    const loaded = loadScope(home);
    assert.deepEqual(JSON.parse(JSON.stringify(loaded)), JSON.parse(JSON.stringify(saved)));
    assert.equal(loaded.presets.mode, "exclude");
    assert.equal(loaded.layers.boost, false);
    // no leftover temp files
    const leftovers = fs.readdirSync(path.join(home, "dsh-purge")).filter((n) => n.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);
    // overwriting works
    saveScope(home, { presets: { mode: "allow", list: ["a"] } });
    assert.deepEqual([...loadScope(home).presets.list], ["a"]);
    assert.equal(loadScope(home).presets.mode, "allow");
    // saving garbage yields defaults on disk
    saveScope(home, null);
    assert.equal(loadScope(home).presets.mode, "all");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
