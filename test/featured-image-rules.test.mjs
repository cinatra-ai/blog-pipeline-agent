// The featured image's rules, on the pipeline's road (cinatra-ai/cinatra#6391).
//
// Core's former blog image code asked for one original landscape 16:9 hero
// image in a clean, modern, editorial website style, with no text, letters,
// logos, UI screenshots, watermarks or split-panel layouts, and with no named
// people, podcast guests, speakers or recognizable brands from the source
// material. Those rules are now the instruction of the image generator's step,
// and this pipeline runs an embedded copy of that step. The picture is filed by
// the host's image tool (`file_image`), which takes the record's prompt and no
// size or format input, so the rules reach the picture in the prompt text.
//
// These tests pin the sentences in the embedded copy, and pin the copy's
// instruction by the hash that the image generator's own test pins for its
// step, so the copy and the standalone step cannot drift apart unseen. They
// read the SHIPPED flow file.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const oas = JSON.parse(readFileSync(join(root, "cinatra", "oas.json"), "utf8"));
const refs = oas.$referenced_components;
const copy =
  refs["blog-image-generator-agent-subflow"].$referenced_components["blog-image-generator-agent__generate"];
const system = copy.data.system;

const RULES = [
  "- It is one original landscape 16:9 hero image for a company blog post.",
  "- It shows the main point of the post in a clean, modern, editorial website style. Prefer a polished marketing-editorial illustration or an art-directed scene that makes the main business idea clear.",
  "- It shows no text, no letters, no logos, no interface screenshots, no watermarks and no split-panel layout.",
  "- It shows no named people, podcast guests, speakers or recognizable brands from the post. The brand voice given for the run may shape the look, but it is never drawn in the picture as a logo or a name.",
];
const CLOSING =
  '"One original landscape 16:9 hero image for a company blog post, in a clean, modern, editorial website style, as a polished marketing-editorial illustration or art-directed scene that makes the main business idea clear. No text, letters, logos, interface screenshots, watermarks or split-panel layouts. No named people, podcast guests, speakers or recognizable brands from the post."';

// The sha-256 of the step's `data` (instruction, turn, model choice), keys in
// sorted order: the value the image generator's test/picture-rules.test.mjs
// pins for its own step.
const INSTRUCTION_SHA256 = "d5f2f3cd40270c8bdb22f6269b2a1bdfbde3982b845bab156c78f3bf2a3d07f9";

/** A JSON value with every object's keys in sorted order, as one string. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

test("the embedded image step states each rule of the picture, word for word", () => {
  assert.ok(system.includes("## The picture's rules\nThese rules hold for the picture whichever way its prompt comes:\n"));
  for (const rule of RULES) assert.ok(system.includes(`${rule}\n`), `the copy states: ${rule}`);
  assert.ok(
    system.includes(
      `Either way, the prompt ends with these sentences, word for word, so that every rule goes with it to the picture: ${CLOSING}\n`,
    ),
  );
});

test("the embedded image step's instruction equals the image generator's own step", () => {
  const digest = createHash("sha256").update(canonical(copy.data)).digest("hex");
  assert.equal(digest, INSTRUCTION_SHA256, "the copy differs from the step the image generator pins");
});

test("the picture is filed from the record's prompt, so the rules reach it", () => {
  const file = refs.file_image;
  assert.equal(file.data.tool, "artifact_image_generate");
  assert.match(file.data.input.prompt, /\{\{ image\.prompt \}\}$/);
});

test("the embedded image step is offered exactly one tool, the read tool of its context slot (cinatra-ai/blog-image-generator-agent#23)", () => {
  assert.deepEqual(copy.metadata.cinatra.tools, ["artifact_representation_get"]);
  assert.deepEqual(copy.data.toolbox_ids, []);
  assert.match(system, /the one tool you may call is `artifact_representation_get`/);
  assert.match(system, /Do NOT call any other MCP tool/);
});
