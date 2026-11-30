// THE BRAND VOICE IS CHECKED AND READ BY THE FLOW'S OWN STEPS (cinatra-ai/cinatra#5107).
//
// The pack used to declare one host-run tool module (`brand_voice_text`) that
// took the run's brand-voice pick, checked it, read the picked artifact and
// answered its text; the embedded draft writer and image generator called the
// same module of their own packs. An agent ships a flow and skills, no code the
// host runs. The pipeline's own graph now does the same with its own steps, right
// after the start, so a pick that cannot be used ends the run before an idea is
// taken (the work step here is prepare_ideas):
//
//   brand_voice_wrap (template) -> brand_voice_check (jq extract) ->
//   brand_voice_branch: pick -> read_brand_voice (the host's artifact_content_read,
//   bound to the brand-voice type) -> brand_voice_text_wrap (template) ->
//   brand_voice_text (jq extract) -> brand_voice_text_branch: text -> the work step;
//   none (nothing was picked) -> brand_voice_text_wrap, no read, the empty text;
//   every other verdict -> one closing sentence (an OutputMessageNode) -> end.
//
// The cases run the steps as the runtime wires them: they follow the control and
// data edges from brand_voice_wrap, render the template steps, run the extract
// steps' jq programs with the jq command line tool (it must be on the PATH; the
// runtime runs the same programs through jq for Python, on the step's parsed
// text), take the branch the mapping names (an unmapped verdict takes
// `default`), answer the read from a fake, and stop at the work step or at a
// closing sentence. An input whose source did not run takes its default, as the
// runtime's flow executor does.
//
// The embedded copies of the draft writer and the image generator carry the
// same steps (copied from those packs' own flows, ids prefixed); the last cases
// hold all three to the same checks.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const oas = JSON.parse(readFileSync(join(root, "cinatra", "oas.json"), "utf8"));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const refs = oas.$referenced_components;

const WORK = "prepare_ideas";
const CONTEXT = "start";

const BRAND_VOICE = "@cinatra-ai/brand-voice-artifact";
const BRAND_VOICE_TYPE = "@cinatra-ai/brand-voice-artifact:guide";

// The retired module's sentences, word for word (its REFUSAL_SENTENCES, minus
// the PDF sentence: a PDF is now refused by the host's own content read).
const SENTENCES = {
  brand_voice_missing: "The brand voice for this run did not reach this step; start the run again.",
  brand_voice_more_than_one: "More than one brand voice was picked; pick exactly one brand voice.",
  brand_voice_not_one: "The chosen item is not a brand voice; pick a brand voice.",
  brand_voice_unreadable: "The chosen brand voice cannot be read; pick another brand voice.",
  brand_voice_too_long: "This brand voice is too long to read; pick a shorter brand voice.",
  brand_voice_empty: "This brand voice has no text; pick another brand voice.",
};

const refOf = (r) => r?.$component_ref;

/** The slot form the template steps use: a value as JSON, every backtick escaped. */
const TEMPLATE_SLOT = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\|\s*tojson\s*\|\s*replace\('`',\s*'\\\\u0060'\)\s*\}\}/g;

/** Renders a template step: only the slot form above; anything else throws. */
function renderTemplate(step, inputs) {
  if (/\{\{|\{%|\{#/.test(step.template.replace(TEMPLATE_SLOT, ""))) {
    throw new Error(`${step.id}: a template form this trace does not render`);
  }
  return step.template.replace(TEMPLATE_SLOT, (_, name) => {
    if (!Object.hasOwn(inputs, name)) throw new Error(`${step.id}: the slot ${name} has no input`);
    return JSON.stringify(inputs[name] ?? null).replace(/`/g, "\\u0060");
  });
}

/** Runs one jq program on a JSON text; null when the program answers null or fails. */
function jq(program, text) {
  try {
    return JSON.parse(execFileSync("jq", ["-c", program], { input: text, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] }));
  } catch {
    return null;
  }
}

/** Runs an extract step on a text it reads whole: a program that answers null leaves the output at its default. */
function extract(step, text) {
  assert.equal(text.includes("```"), false, `${step.id} is given no code fence`);
  JSON.parse(text);
  const outputs = {};
  for (const output of step.outputs) {
    const answer = jq(step.output_values[output.title], text);
    outputs[output.title] = answer === null ? output.default : answer;
  }
  return outputs;
}

/** Fills every `{{ name }}` slot of the strings in `value` from `inputs`. */
function fill(value, inputs) {
  if (typeof value === "string") {
    return value.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_, name) => {
      if (!Object.hasOwn(inputs, name)) throw new Error(`the slot ${name} has no input`);
      return String(inputs[name]);
    });
  }
  if (Array.isArray(value)) return value.map((v) => fill(v, inputs));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, inputs)]));
  return value;
}

/**
 * Runs the steps from brand_voice_wrap with `bindings` on its pick input.
 * `readAnswer(input)` answers the host's content read (or throws, as a refused
 * read stops the run). Returns where the run stopped, the text the work step is
 * given, and every read the run made.
 */
function run(bindings, readAnswer = () => assert.fail("no read was expected")) {
  const produced = new Map();
  const reads = [];
  const inputsOf = (id) => {
    const node = refs[id];
    const inputs = {};
    for (const input of node.inputs ?? []) {
      const edge = oas.data_flow_connections.find(
        (e) => refOf(e.destination_node) === id && e.destination_input === input.title,
      );
      const key = edge && `${refOf(edge.source_node)}.${edge.source_output}`;
      if (key === "start.cinatra_run_id") inputs[input.title] = "run-1";
      else if (key && produced.has(key)) inputs[input.title] = produced.get(key);
      else if (!edge && input.title === "brandVoiceContextSlotBindings") inputs[input.title] = bindings;
      else if (Object.hasOwn(input, "default")) inputs[input.title] = input.default;
      else throw new Error(`${id}.${input.title} has no value`);
    }
    return inputs;
  };
  const setOutputs = (id, outputs) => {
    for (const [k, v] of Object.entries(outputs)) produced.set(`${id}.${k}`, v);
  };
  const next = (id, branch) => {
    const edges = oas.control_flow_connections.filter(
      (e) => refOf(e.from_node) === id && (branch === undefined ? e.from_branch === undefined : e.from_branch === branch),
    );
    assert.equal(edges.length, 1, `${id} has one edge for ${branch ?? "next"}`);
    return refOf(edges[0].to_node);
  };
  let id = "brand_voice_wrap";
  for (let steps = 0; steps < 50; steps += 1) {
    const node = refs[id];
    // The pipeline's own graph only checks the brand voice (the embedded agents
    // read it for their own steps), so the text is the check's answer.
    if (id === WORK) return { stop: WORK, text: produced.get("brand_voice_text.brandVoiceText"), reads };
    if (node.component_type === "OutputMessageNode") {
      assert.equal(next(id), "end", `${id} ends the run`);
      return { stop: id, message: node.message, reads };
    }
    const inputs = inputsOf(id);
    if (node.component_type === "PluginTemplateNode") {
      setOutputs(id, { output: renderTemplate(node, inputs) });
      id = next(id);
    } else if (node.component_type === "PluginExtractNode") {
      setOutputs(id, extract(node, inputs.text));
      id = next(id);
    } else if (node.component_type === "BranchingNode") {
      const branch = Object.hasOwn(node.mapping, inputs.verdict) ? node.mapping[inputs.verdict] : "default";
      id = next(id, branch);
    } else if (node.component_type === "ApiNode") {
      const call = fill(node.data, inputs);
      reads.push(call);
      const answer = readAnswer(call.input);
      setOutputs(id, Object.fromEntries(node.outputs.map((o) => [o.title, answer[o.title]])));
      id = next(id);
    } else {
      throw new Error(`${id}: a step this trace does not run`);
    }
  }
  throw new Error("the run did not stop");
}

const ref = (extra = {}) => ({
  artifactId: "art-voice-1",
  representationRevisionId: "rev-voice-1",
  extension: BRAND_VOICE,
  ...extra,
});
const binding = (refsList) => JSON.stringify([{ slotId: "brandVoice", refs: refsList }]);
const goodRead = (text = "Warm, plain, short sentences.") => () => ({ objectType: BRAND_VOICE_TYPE, text, truncated: false });

test("jq is on the PATH (the extract programs run through it)", () => {
  assert.doesNotThrow(() => execFileSync("jq", ["--version"]), "install jq to run this suite");
});

test("one picked brand voice: its words reach the work step, read at the picked revision and bound to its type", () => {
  const result = run(binding([ref()]), goodRead("Warm, plain, short sentences."));
  assert.equal(result.stop, WORK);
  assert.equal(result.text, "Warm, plain, short sentences.");
  assert.equal(result.reads.length, 1);
  assert.deepEqual(result.reads[0], {
    tool: "artifact_content_read",
    input: { artifactId: "art-voice-1", representationRevisionId: "rev-voice-1", objectType: BRAND_VOICE_TYPE },
    agent_run_id: "run-1",
  });
});

test("a pick that names no revision is read at the latest revision (an empty revision is no revision to the host)", () => {
  // cinatra src/lib/extension-scoped-tools.ts runArtifactRead hands the string on;
  // src/lib/artifacts/extension-artifact-reads.ts extensionArtifactContentRead
  // passes a revision only when it is not empty, so the latest is read.
  const pick = ref();
  delete pick.representationRevisionId;
  const result = run(binding([pick]), goodRead());
  assert.equal(result.stop, WORK);
  assert.equal(result.reads[0].input.representationRevisionId, "");
});

test("no brand voice picked: the run goes on with the empty text, and nothing is read", () => {
  const result = run(binding([]));
  assert.equal(result.stop, WORK);
  assert.equal(result.text, "");
  assert.equal(result.reads.length, 0);
});

test("the binding as a list (not as its JSON text) is read the same way", () => {
  assert.equal(run([{ slotId: "brandVoice", refs: [ref()] }], goodRead("x")).text, "x");
  assert.equal(run([{ slotId: "brandVoice", refs: [] }]).text, "");
});

test("each pick the module refused before any read ends the run with its sentence, and nothing is read", () => {
  const cases = [
    ["two brand voices", binding([ref(), ref({ artifactId: "art-voice-2" })]), "brand_voice_more_than_one"],
    ["a ref of another package", binding([ref({ extension: "@cinatra-ai/blog-post-artifact" })]), "brand_voice_not_one"],
    ["a ref that names no package", binding([ref({ extension: undefined })]), "brand_voice_not_one"],
    ["a blank artifact id", binding([ref({ artifactId: " \t  ﻿" })]), "brand_voice_missing"],
    ["an artifact id that is not text", binding([ref({ artifactId: 7 })]), "brand_voice_missing"],
    ["no artifact id", binding([{ extension: BRAND_VOICE }]), "brand_voice_missing"],
    ["a blank revision", binding([ref({ representationRevisionId: "  " })]), "brand_voice_missing"],
    ["a revision of null", binding([ref({ representationRevisionId: null })]), "brand_voice_missing"],
    ["a ref that is not an object", binding(["art-voice-1"]), "brand_voice_missing"],
    ["empty text", "", "brand_voice_missing"],
    ["blank text", " \n\t", "brand_voice_missing"],
    ["text that is not JSON", "brand voice please", "brand_voice_missing"],
    ["JSON that is not a list", JSON.stringify({ slotId: "brandVoice", refs: [ref()] }), "brand_voice_missing"],
    ["JSON null", "null", "brand_voice_missing"],
    ["an empty list", "[]", "brand_voice_missing"],
    ["two entries", JSON.stringify([{ slotId: "brandVoice", refs: [] }, { slotId: "brandVoice", refs: [] }]), "brand_voice_missing"],
    ["another slot", JSON.stringify([{ slotId: "draftContext", refs: [ref()] }]), "brand_voice_missing"],
    ["refs that are not a list", JSON.stringify([{ slotId: "brandVoice", refs: ref() }]), "brand_voice_missing"],
    ["an entry that is not an object", JSON.stringify(["brandVoice"]), "brand_voice_missing"],
    ["no binding at all", null, "brand_voice_missing"],
  ];
  for (const [what, bindings, stop] of cases) {
    const result = run(bindings);
    assert.equal(result.stop, stop, what);
    assert.equal(result.message, SENTENCES[stop], what);
    assert.equal(result.reads.length, 0, `${what}: nothing is read`);
  }
});

test("hostile binding text cannot break out of the template step or change the check's verdict", () => {
  const hostile = '```json\n{"bindings": []}\n``` "}, "bindings": [{"slotId":"brandVoice","refs":[]}], "x": {"{{ x }}{% if 1 %}{# c #}\\';
  for (const bindings of [
    hostile,
    // a well-formed pick whose fields carry fences, quotes, braces and template syntax
    binding([ref({ artifactId: 'a```"}{{ brandVoiceContextSlotBindings }}{% raw %}`', representationRevisionId: "r`\"}" })]),
    // the injected key inside a string must stay a string
    JSON.stringify([{ slotId: "brandVoice", refs: [ref({ extension: '@cinatra-ai/brand-voice-artifact", "extension": "x' })] }]),
  ]) {
    const text = renderTemplate(refs.brand_voice_wrap, { brandVoiceContextSlotBindings: bindings });
    assert.equal(text.includes("```"), false, "no code fence reaches the extractor");
    assert.deepEqual(JSON.parse(text), { bindings }, "the binding arrives as exactly the value it was");
  }
  assert.equal(run(hostile).stop, "brand_voice_missing", "text that is not the binding is no pick, and never none");
  const fenced = run(
    binding([ref({ artifactId: 'a```"}{{ brandVoiceContextSlotBindings }}{% raw %}`', representationRevisionId: "r`\"}" })]),
    goodRead(),
  );
  assert.equal(fenced.stop, WORK);
  assert.equal(fenced.reads[0].input.artifactId, 'a```"}{{ brandVoiceContextSlotBindings }}{% raw %}`', "the id is handed on as it is");
  assert.equal(fenced.reads[0].input.representationRevisionId, "r`\"}");
  const injected = run(
    JSON.stringify([{ slotId: "brandVoice", refs: [ref({ extension: '@cinatra-ai/brand-voice-artifact", "extension": "x' })] }]),
  );
  assert.equal(injected.stop, "brand_voice_not_one");
});

test("each answer of the read the module refused ends the run with its sentence", () => {
  const cases = [
    ["another type", { objectType: "@cinatra-ai/blog-post-artifact:post", text: "x", truncated: false }, "brand_voice_not_one"],
    ["no type", { text: "x", truncated: false }, "brand_voice_unreadable"],
    ["words that are not text", { objectType: BRAND_VOICE_TYPE, text: null, truncated: false }, "brand_voice_unreadable"],
    ["words cut short", { objectType: BRAND_VOICE_TYPE, text: "x".repeat(10), truncated: true }, "brand_voice_too_long"],
    ["blank words", { objectType: BRAND_VOICE_TYPE, text: " \n 　 ", truncated: false }, "brand_voice_empty"],
    ["empty words", { objectType: BRAND_VOICE_TYPE, text: "", truncated: false }, "brand_voice_empty"],
  ];
  for (const [what, answer, stop] of cases) {
    const result = run(binding([ref()]), () => answer);
    assert.equal(result.stop, stop, what);
    assert.equal(result.message, SENTENCES[stop], what);
  }
});

test("the words reach the work step unchanged, fences and template syntax included", () => {
  const words = "Say ```this``` {{ not_a_slot }} {% if %} \"quoted\" \\ and\nnew lines.";
  const result = run(binding([ref()]), goodRead(words));
  assert.equal(result.stop, WORK);
  assert.equal(result.text, words);
});

test("a read the host refuses stops the run at the read, before any sentence or the work step", () => {
  // A PDF, an artifact of another type, one this run cannot see or a revision that
  // does not resolve is refused by the host's content read (403/404); the runtime's
  // ApiNode fails the run with that answer.
  assert.throws(
    () =>
      run(binding([ref()]), () => {
        throw new Error("artifact_content_read: application/pdf is not a text representation");
      }),
    /application\/pdf/,
  );
});

test("every branch has its edge, and every verdict the check does not name ends the run", () => {
  const branches = (id) =>
    Object.fromEntries(
      oas.control_flow_connections.filter((e) => refOf(e.from_node) === id).map((e) => [e.from_branch, refOf(e.to_node)]),
    );
  assert.deepEqual(branches("brand_voice_branch"), {
    pick: "read_brand_voice",
    none: "brand_voice_text_wrap",
    "more-than-one": "brand_voice_more_than_one",
    "not-a-brand-voice": "brand_voice_not_one",
    default: "brand_voice_missing",
  });
  assert.deepEqual(branches("brand_voice_text_branch"), {
    text: WORK,
    "not-a-brand-voice": "brand_voice_not_one",
    "too-long": "brand_voice_too_long",
    empty: "brand_voice_empty",
    default: "brand_voice_unreadable",
  });
  for (const id of ["brand_voice_branch", "brand_voice_text_branch"]) {
    assert.deepEqual([...refs[id].branches].sort(), Object.keys(branches(id)).sort(), `${id} declares exactly its edges`);
    for (const [verdict, branch] of Object.entries(refs[id].mapping)) assert.equal(verdict, branch);
  }
  // A program error leaves the verdict at "" and takes the refusal branch.
  for (const id of ["brand_voice_check", "brand_voice_text"]) {
    assert.equal(refs[id].outputs.find((o) => o.title === "verdict").default, "");
  }
  const into = (id) => oas.control_flow_connections.filter((e) => refOf(e.to_node) === id).map((e) => [refOf(e.from_node), e.from_branch]);
  assert.deepEqual(into("read_brand_voice"), [["brand_voice_branch", "pick"]], "the read runs only for one checked pick");
  assert.deepEqual(into("brand_voice_wrap"), [[CONTEXT, undefined]]);
});

test("the closing sentences are the module's, one step each, and each ends the run", () => {
  for (const [id, sentence] of Object.entries(SENTENCES)) {
    assert.equal(refs[id]?.component_type, "OutputMessageNode", id);
    assert.equal(refs[id].message, sentence, id);
    assert.deepEqual(
      oas.control_flow_connections.filter((e) => refOf(e.from_node) === id).map((e) => refOf(e.to_node)),
      ["end"],
    );
    assert.ok(oas.nodes.some((n) => refOf(n) === id), `${id} is a node of the flow`);
  }
});

test("no brand-voice code is left: no tool module, no declaration, no step that calls it", () => {
  assert.deepEqual(
    manifest.cinatra.tools.map((t) => t.name),
    ["stored_ideas"],
    "stored_ideas is the one tool module this pack still declares",
  );
  assert.equal(existsSync(join(root, "cinatra", "tools", "brand-voice-text.mjs")), false);
  assert.doesNotMatch(JSON.stringify(oas), /"name":"brand_voice_text"/);
});

/** The embedded definitions that carry the brand-voice steps, with their id prefix. */
const EMBEDDED = [
  ["blog-draft-writer-agent-subflow", "blog-draft-writer-agent__", "@cinatra-ai/blog-draft-writer-agent", "write"],
  ["blog-image-generator-agent-subflow", "blog-image-generator-agent__", "@cinatra-ai/blog-image-generator-agent", "generate"],
];
const STEP_IDS = [
  "brand_voice_wrap",
  "brand_voice_check",
  "brand_voice_branch",
  "read_brand_voice",
  "brand_voice_text_wrap",
  "brand_voice_text",
  "brand_voice_text_branch",
  ...Object.keys(SENTENCES),
];

test("the embedded draft writer and image generator make the same checks with the same sentences", () => {
  for (const [key, prefix, packageName, work] of EMBEDDED) {
    const def = refs[key];
    const inner = def.$referenced_components;
    for (const id of STEP_IDS) {
      const copy = inner[prefix + id];
      assert.ok(copy, `${key} has no ${prefix + id}`);
      assert.equal(copy.id, prefix + id);
      const own = refs[id];
      assert.equal(copy.component_type, own.component_type, id);
      // The programs, the templates, the call, the branches and the sentences are the same;
      // only the names the copy runs under differ (its package, the pick's input type, the step it hands on to).
      for (const field of ["output_values", "template", "data", "mapping", "branches", "message", "outputs"]) {
        assert.deepEqual(copy[field], own[field], `${key} ${id}.${field}`);
      }
    }
    assert.equal(inner[`${prefix}read_brand_voice`].metadata.cinatra.packageName, packageName);
    assert.deepEqual(
      inner[`${prefix}brand_voice_wrap`].inputs.map((i) => [i.title, i.type]),
      [["brandVoiceContextSlotBindings", "string"]],
      `${key} takes the handed-down pick as text`,
    );
    const branchTo = Object.fromEntries(
      def.control_flow_connections
        .filter((e) => refOf(e.from_node) === `${prefix}brand_voice_text_branch`)
        .map((e) => [e.from_branch, refOf(e.to_node)]),
    );
    assert.equal(branchTo.text, prefix + work, `${key} hands the text to its own work step`);
    const fed = def.data_flow_connections.filter(
      (e) => refOf(e.destination_node) === prefix + work && e.destination_input === "brandVoiceText",
    );
    assert.deepEqual(fed.map((e) => [refOf(e.source_node), e.source_output]), [[`${prefix}brand_voice_text`, "brandVoiceText"]]);
  }
});

test("a pick that cannot be used ends the run with nothing but the brand voice's own steps behind it", () => {
  // Every road from the start through a closing sentence: no idea is offered or
  // taken, nothing is written, no child runs.
  const allowed = new Set(["start", "end", ...STEP_IDS]);
  const next = new Map();
  for (const e of oas.control_flow_connections) {
    if (!next.has(refOf(e.from_node))) next.set(refOf(e.from_node), []);
    next.get(refOf(e.from_node)).push(refOf(e.to_node));
  }
  const found = [];
  const walk = (id, road) => {
    if (road.includes(id)) return;
    const here = [...road, id];
    if (refs[id]?.component_type === "EndNode") {
      found.push(here);
      return;
    }
    for (const to of next.get(id) ?? []) walk(to, here);
  };
  walk(refOf(oas.start_node), []);
  const closing = found.filter((road) => road.some((id) => Object.hasOwn(SENTENCES, id)));
  assert.equal(closing.length > 0, true);
  for (const road of closing) {
    assert.deepEqual(road.filter((id) => !allowed.has(id)), [], `the road ${road.join("->")} runs more than the brand voice's steps`);
  }
});
