/**
 * THE IDEA STEP'S PICK IS DECLARED REQUIRED, AND THE EMPTY LIST STILL HAS A ROAD OUT.
 *
 * The host keeps a mid-run gate's Continue unavailable while a property that the
 * gate's `inputMessageSchema` marks `"x-required": true` has no value from the
 * gate's renderer (cinatra-ai/cinatra#4436). The idea step declares its one
 * property, `selectedIdeaJson`, that way, with no `default`: a property with a
 * `default` counts as answered, and then nothing holds the Continue.
 *
 * With no idea on offer the renderer answers the pick with its no-pick value. The
 * step after the gate (the flow's reserve_pick check, cinatra-ai/cinatra#5107) must
 * never read that value as a pick: its verdict takes the refusal branch with a
 * plain sentence, so no reservation is written, both for the empty list and for a
 * list that holds ideas.
 *
 *   node --test test/idea-pick-required.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const OAS = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8"));
const GATE = OAS.$referenced_components.idea_selection_gate;
const RENDERER_URL = new URL("../src/renderers/idea-selection.ts", import.meta.url);

/** The renderer's own no-pick value, read from its module, never retyped here. */
async function noPickValue() {
  const mod = await import(RENDERER_URL.href);
  assert.equal(typeof mod.NO_PICK_JSON, "string", "the renderer exports its no-pick value");
  return mod.NO_PICK_JSON;
}

const STEPS = OAS.$referenced_components;
const SLOT = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\|\s*tojson\s*\|\s*replace\('`',\s*'\\\\u0060'\)\s*\}\}/g;

/** Runs the reserve_pick check as the runtime does: its template, then its jq programs. */
function reservePick(inputs) {
  const text = STEPS.reserve_pick_wrap.template.replace(SLOT, (_, name) =>
    JSON.stringify(inputs[name]).replace(/`/g, "\\u0060"),
  );
  const outputs = {};
  for (const output of STEPS.reserve_pick.outputs) {
    let answer = null;
    try {
      answer = JSON.parse(
        execFileSync("jq", ["-c", STEPS.reserve_pick.output_values[output.title]], {
          input: text, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
        }),
      );
    } catch {
      answer = null;
    }
    outputs[output.title] = answer === null ? output.default : answer;
  }
  return outputs;
}

const OFFERED = [
  {
    artifactId: "idea-a",
    representationRevisionId: "rev-a",
    title: "Shipping on Fridays",
    text: "Shipping on Fridays\nWhy a Friday deploy is a habit, not a risk.",
  },
];

describe("the idea step's schema", () => {
  it("declares selectedIdeaJson with the literal x-required true and no default", () => {
    const schema = GATE.metadata.cinatra.inputMessageSchema;
    const property = schema.properties.selectedIdeaJson;
    assert.ok(property && typeof property === "object", "the gate declares selectedIdeaJson");
    assert.equal(property["x-required"], true, "the pick is declared x-required, as the literal true");
    assert.ok(
      !Object.prototype.hasOwnProperty.call(property, "default"),
      "the pick declares no default, which the host would read as an answer",
    );
  });

  it("no longer says that the pick is not a required field", () => {
    const description = GATE.metadata.cinatra.description;
    assert.equal(typeof description, "string");
    assert.doesNotMatch(description, /not a required field/i);
    assert.match(description, /x-required/, "the description names the declaration");
  });
});

describe("the no-pick value at the reserve step", () => {
  it("names no idea", async () => {
    const parsed = JSON.parse(await noPickValue());
    assert.ok(parsed && typeof parsed === "object" && !Array.isArray(parsed));
    assert.ok(!("artifactId" in parsed), "it names no artifact");
    assert.ok(!("representationRevisionId" in parsed), "it names no revision");
  });

  for (const [name, offered] of [
    ["an empty offered list", []],
    ["an offered list that holds an idea", OFFERED],
  ]) {
    it(`with ${name}, takes the refusal branch with a reason, and the write is not reached`, async () => {
      const pick = await noPickValue();
      const result = reservePick({ selectedIdeaJson: pick, ideas: offered });
      assert.notEqual(result.verdict, "ok");
      assert.ok(!Object.hasOwn(STEPS.reserve_pick_branch.mapping, result.verdict), "the verdict takes the default branch");
      assert.equal(typeof result.sentence, "string");
      assert.notEqual(result.sentence.trim(), "", "the run ends with a plain reason");
      const into = OAS.control_flow_connections
        .filter((e) => e.to_node.$component_ref === "reserve_write")
        .map((e) => [e.from_node.$component_ref, e.from_branch]);
      assert.deepEqual(into, [["reserve_pick_branch", "ok"]], "only an ok verdict reaches the write");
      assert.equal(result.ideaArtifactId, "", "no idea was handed on");
    });
  }
});
