/**
 * THE IDEA STEP'S DECLARED WORDS.
 *
 * The host draws the stored-ideas step from what this pack declares on its one
 * field-renderer binding: the question the step asks, and the message it shows
 * when the declared list is empty. The run waits at that step, so the message
 * never sends the reader away to start the pipeline again, and the list is read
 * once when the run reaches the step, so the message never promises a new list
 * on reopening it. The sentence the flow's offer step answers for an empty offer
 * (cinatra-ai/cinatra#5107) is the declared message, word for word.
 *
 *   node --test test/idea-step-declaration.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const BINDING_ID = "@cinatra-ai/blog-pipeline-agent:idea-selection";
const MAX_PARAMS_JSON_BYTES = 2048;

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const STEPS = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8")).$referenced_components;

/**
 * The sentence the offer step answers when the organisation holds no idea: the
 * walk found nothing, so no read ran and offer_wrap renders its inputs' defaults.
 */
async function emptyOfferReason() {
  const defaults = Object.fromEntries(STEPS.offer_wrap.inputs.map((i) => [i.title, i.default]));
  const text = STEPS.offer_wrap.template.replace(
    /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\|[^}]*\}\}/g,
    (_, name) => JSON.stringify(defaults[name]).replace(/`/g, "\\u0060"),
  );
  const run = (title) =>
    JSON.parse(execFileSync("jq", ["-c", STEPS.offer.output_values[title]], { input: text, encoding: "utf8" }));
  assert.deepEqual(run("ideas"), [], "nothing is offered");
  return run("reason");
}

function theBinding() {
  const bindings = manifest.cinatra?.fieldRenderers ?? [];
  const matching = bindings.filter((b) => b && b.id === BINDING_ID);
  assert.equal(matching.length, 1, "exactly one binding carries the idea step");
  return matching[0];
}

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

describe("the idea step's declared words", () => {
  it("the one binding carries a question and an empty-state message as plain JSON", () => {
    const binding = theBinding();
    const params = binding.params;
    assert.ok(isPlainObject(params), "params is a plain object");
    assert.deepEqual(Object.keys(params).sort(), ["emptyStateMessage", "question"]);
    for (const key of ["question", "emptyStateMessage"]) {
      assert.equal(typeof params[key], "string", `${key} is a string`);
      assert.notEqual(params[key].trim(), "", `${key} is not blank`);
    }
    const serialized = JSON.stringify(params);
    assert.ok(
      Buffer.byteLength(serialized, "utf8") <= MAX_PARAMS_JSON_BYTES,
      "params serialize to 2048 bytes or less",
    );
    assert.equal(JSON.stringify(JSON.parse(serialized)), serialized, "params round-trip as plain JSON");
  });

  it("the sentence an empty offer returns is the declared message, word for word", async () => {
    const declared = theBinding().params?.emptyStateMessage;
    assert.equal(await emptyOfferReason(), declared);
  });

  it("the message never sends the reader away from a run that waits, and never promises a new list", async () => {
    const declared = theBinding().params?.emptyStateMessage;
    const reason = await emptyOfferReason();
    assert.equal(typeof declared, "string", "an empty-state message is declared");
    for (const text of [reason, declared]) {
      assert.doesNotMatch(text, /start the pipeline/i);
      assert.doesNotMatch(text, /open this step again|refresh/i);
    }
  });
});
