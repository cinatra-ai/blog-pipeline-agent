/**
 * THE IDEA STEP'S DECLARED WORDS.
 *
 * The host draws the stored-ideas step from the choice the gate declares
 * (`metadata.cinatra.choice`, cinatra-ai/cinatra#5851): the question it asks,
 * its Continue, the message for an empty list and the one for a list it could
 * not read. The pack draws nothing itself. An empty list never reaches the step:
 * the run ends in front of it with the offer's sentence, which is the declared
 * empty message, word for word, so the two can never say different things.
 *
 *   node --test test/idea-step-declaration.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const STEPS = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8")).$referenced_components;
const CHOICE = STEPS.idea_selection_gate.metadata.cinatra.choice;

/**
 * The sentence the offer step answers when the organisation holds no idea: the
 * walk found nothing, so no read ran and offer_wrap renders its inputs' defaults.
 */
function emptyOfferReason() {
  const defaults = Object.fromEntries(STEPS.offer_wrap.inputs.map((i) => [i.title, i.default]));
  const text = STEPS.offer_wrap.template.replace(
    /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\|[^}]*\}\}/g,
    (_, name) => JSON.stringify(defaults[name]).replace(/`/g, "\\u0060"),
  );
  const run = (title) =>
    JSON.parse(execFileSync("jq", ["-c", STEPS.offer.output_values[title]], { input: text, encoding: "utf8" }));
  assert.deepEqual(run("ideas"), [], "nothing is offered");
  assert.equal(run("offering"), "none", "and the offer says so, for the branch in front of the step");
  return run("reason");
}

describe("the idea step's declared words", () => {
  it("are the choice's own, as plain texts, and the pack declares no screen", () => {
    assert.deepEqual(
      Object.keys(CHOICE).sort(),
      ["emptyText", "errorText", "minSelected", "question", "rowsFrom", "selection", "submitLabel"],
    );
    for (const key of ["question", "submitLabel", "emptyText", "errorText"]) {
      assert.equal(typeof CHOICE[key], "string", `${key} is a string`);
      assert.notEqual(CHOICE[key].trim(), "", `${key} is not blank`);
      assert.ok(CHOICE[key].length <= 2000, `${key} is within the surface's text bound`);
    }
    assert.equal(CHOICE.question, "Which stored blog idea should this run draft?");
    assert.equal(manifest.cinatra.fieldRenderers, undefined);
  });

  it("the sentence an empty offer ends the run with is the declared empty message, word for word", () => {
    assert.equal(emptyOfferReason(), CHOICE.emptyText);
  });

  it("the message never sends the reader away to start again, and never promises a new list", () => {
    for (const text of [emptyOfferReason(), CHOICE.emptyText]) {
      assert.doesNotMatch(text, /start the pipeline/i);
      assert.doesNotMatch(text, /open this step again|refresh/i);
    }
  });
});
