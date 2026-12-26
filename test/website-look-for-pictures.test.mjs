// THE FEATURED IMAGE MATCHES THE COMPANY'S WEBSITE (cinatra-ai/cinatra#6391).
//
// Core's former blog image code fetched the company website and put four cues
// from it into the picture's prompt (page title, meta description, theme colour
// and the first 800 characters of the visible text), with the sentence: "The
// image should feel like it belongs on the company's website and should match
// its visual tone, color direction, and level of sophistication as closely as
// the provided website cues allow." That code left core. The run now reads the
// page at its company address through an embedded copy of the web reading agent
// (@cinatra-ai/web-scrape-agent), as it embeds its other children, and hands
// the cues to the image step's declared `websiteStyleCues` input:
//
//   write_draft -> write_excerpt -> website_cues_wrap (template) -> website_cues_request (jq) ->
//   website_cues_branch: read -> website_flow (the web reading agent) ->
//   website_cues_text_wrap (template) -> website_cues_text (jq) -> image_flow;
//   any other verdict -> website_cues_text_wrap, no read, the empty cues.
//
// The cases run the pipeline's own steps as the runtime wires them: they render
// the template steps, run the extract steps' jq programs with the jq command
// line tool (it must be on the PATH), and give an input whose source did not
// run its default, as the runtime's flow executor does. The web reading itself
// is answered by a fake. They read the SHIPPED flow file.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const oas = JSON.parse(readFileSync(join(root, "cinatra", "oas.json"), "utf8"));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const refs = oas.$referenced_components;

const READER = "@cinatra-ai/web-scrape-agent";
const READER_COPY = "web-scrape-agent-subflow";
const PREFIX = "web-scrape-agent__";
const OLD_SENTENCE =
  "The image should feel like it belongs on the company's website and should match its visual tone, color direction, and level of sophistication as closely as the provided website cues allow.";

// The sha-256 of the web reading agent's own `extract` step `data` (instruction,
// turn, model choice, toolbox), keys in sorted order, at that package's 0.1.4
// (cinatra-ai/web-scrape-agent bf465218; 0.1.3 has the same `data`). The copy embedded here must equal it.
const READER_EXTRACT_SHA256 = "79ce162c91e6bcd4aba1b9f5135d982ca8170927741d980b789a79b801a6419a";

const refOf = (r) => r?.$component_ref;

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

const TEMPLATE_SLOT = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\|\s*tojson\s*\|\s*replace\('`',\s*'\\\\u0060'\)\s*\}\}/g;

function renderTemplate(step, inputs) {
  if (/\{\{|\{%|\{#/.test(step.template.replace(TEMPLATE_SLOT, ""))) {
    throw new Error(`${step.id}: a template form this trace does not render`);
  }
  return step.template.replace(TEMPLATE_SLOT, (_, name) => {
    if (!Object.hasOwn(inputs, name)) throw new Error(`${step.id}: the slot ${name} has no input`);
    return JSON.stringify(inputs[name] ?? null).replace(/`/g, "\\u0060");
  });
}

function jq(program, text) {
  try {
    return JSON.parse(execFileSync("jq", ["-c", program], { input: text, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] }));
  } catch {
    return null;
  }
}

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

/** A reading that could not run (the model service did not answer, answered an error, the network was down). */
const COULD_NOT_RUN = Symbol("could not run");
/** A reading that ran and reported that it could not do its work (the bridge's declared failure). */
const REPORTED_FAILURE = Symbol("reported failure");
const KIND_OF = new Map([[COULD_NOT_RUN, "could_not_run"], [REPORTED_FAILURE, "reported_failure"]]);

/**
 * Runs the steps from write_excerpt's successor to image_flow with `companyUrl`
 * on the run's start. `read(inputs)` answers the web reading step's outputs.
 * Returns the cues image_flow is given and the inputs of every reading made. A reading may answer COULD_NOT_RUN or
 * REPORTED_FAILURE: the application wraps a step its agent declared optional (metadata.cinatra.optional,
 * cinatra-ai/cinatra#6415) at load time, so a tolerated kind goes on with the declared defaults and any other kind
 * ends the run at that step (`stopped`, no cues).
 */
function run(companyUrl, read = () => assert.fail("no reading was expected")) {
  const produced = new Map([["start.companyUrl", companyUrl], ["start.cinatra_run_id", "run-1"]]);
  const reads = [];
  const inputsOf = (id, only = null) => {
    const inputs = {};
    const declared = refs[id].component_type === "FlowNode" ? refs[refOf(refs[id].subflow)].inputs : refs[id].inputs;
    for (const input of (declared ?? []).filter((i) => only === null || i.title === only)) {
      const edge = oas.data_flow_connections.find(
        (e) => refOf(e.destination_node) === id && e.destination_input === input.title,
      );
      const key = edge && `${refOf(edge.source_node)}.${edge.source_output}`;
      if (key && produced.has(key)) inputs[input.title] = produced.get(key);
      else if (Object.hasOwn(input, "default")) inputs[input.title] = input.default;
      else throw new Error(`${id}.${input.title} has no value`);
    }
    return inputs;
  };
  const next = (id, branch) => {
    const edges = oas.control_flow_connections.filter((e) => refOf(e.from_node) === id);
    const edge = edges.find((e) => (e.from_branch ?? null) === branch) ?? edges.find((e) => e.from_branch === "default");
    return refOf(edge.to_node);
  };
  let id = next("write_excerpt", null);
  for (let guard = 0; guard < 20; guard += 1) {
    if (id === "image_flow") return { cues: inputsOf("image_flow", "websiteStyleCues").websiteStyleCues, reads };
    const node = refs[id];
    const inputs = inputsOf(id);
    let branch = null;
    if (node.component_type === "PluginTemplateNode") produced.set(`${id}.output`, renderTemplate(node, inputs));
    else if (node.component_type === "PluginExtractNode") {
      for (const [k, v] of Object.entries(extract(node, inputs.text))) produced.set(`${id}.${k}`, v);
    } else if (node.component_type === "BranchingNode") {
      branch = node.mapping[inputs.verdict] ?? "default";
    } else if (node.component_type === "FlowNode") {
      reads.push(inputs);
      let answer = read(inputs);
      if (KIND_OF.has(answer)) {
        const declared = node.metadata?.cinatra?.optional;
        if (!declared?.tolerates?.includes(KIND_OF.get(answer))) return { stopped: id, cues: undefined, reads };
        answer = { ...declared.defaults };
      }
      for (const [k, v] of Object.entries(answer)) produced.set(`${id}.${k}`, v);
    } else throw new Error(`${id}: a step kind this trace does not run`);
    id = next(id, branch);
  }
  throw new Error("the run never reached the image step");
}

test("jq is on the PATH (the extract programs run through it)", () => {
  assert.match(execFileSync("jq", ["--version"], { encoding: "utf8" }), /jq/);
});

test("the web reading agent is a declared child, embedded as the pipeline embeds its other children", () => {
  const dep = manifest.cinatra.dependencies.filter((d) => d.packageName === READER);
  assert.equal(dep.length, 1, "the web reading agent is declared once");
  assert.deepEqual(
    { edgeType: dep[0].edgeType, requirement: dep[0].requirement, kind: dep[0].kind },
    { edgeType: "runtime", requirement: "required", kind: "agent" },
  );
  const steps = Object.values(refs).filter((c) => c.component_type === "FlowNode" && refOf(c.subflow) === READER_COPY);
  assert.equal(steps.length, 1, "one step runs the web reading agent");
  assert.equal(steps[0].id, "website_flow");
  assert.equal(steps[0].metadata.cinatra.packageName, READER);
  const copy = refs[READER_COPY];
  assert.equal(copy.metadata.cinatra.packageName, READER);
  for (const [id, c] of Object.entries(copy.$referenced_components)) {
    assert.ok(id.startsWith(PREFIX) && c.id === id, `${id} carries the child's prefix`);
  }
  // The copy adds one thing to the child's flow: the two template steps that
  // declare no metadata there declare here that they publish nothing, as this
  // pack's publish gate asks of every step that is not read-only.
  for (const id of ["schema_road", "schema_ref"]) {
    assert.deepEqual(copy.$referenced_components[`${PREFIX}${id}`].metadata, { cinatra: { publishes: false } });
  }
  // The copy declares both differences, so it equals the source except for
  // what it names (core's embedded copy check reads this record).
  const declared = copy.metadata.cinatra.embeddedDifferences;
  assert.deepEqual(
    declared.map(({ step, path }) => ({ step, path })),
    [
      { step: "schema_road", path: "/metadata/cinatra" },
      { step: "schema_ref", path: "/metadata/cinatra" },
    ],
  );
  for (const { reason } of declared) assert.ok(typeof reason === "string" && reason.trim().length > 0);
});

test("the embedded reading step is the web reading agent's own, unchanged", () => {
  const extractStep = refs[READER_COPY].$referenced_components[`${PREFIX}extract`];
  assert.deepEqual(extractStep.data.toolbox_ids, ["web_search"], "it reads the page through the web_search tool");
  const digest = createHash("sha256").update(canonical(extractStep.data)).digest("hex");
  assert.equal(digest, READER_EXTRACT_SHA256, "the copy differs from the web reading agent's own step");
  // The step's tool offer as the source declares it at 0.1.4: a model step in an optional step names its tools.
  assert.deepEqual(extractStep.metadata.cinatra.tools, ["web_search"]);
  assert.equal(refs[READER_COPY].metadata.cinatra.packageVersion, "0.1.4");
});

test("the website reading may fail without stopping the run: it tolerates both kinds of failure, with the default the cues step reads as no page", () => {
  // The agent in charge of the step declares it, for its own step (cinatra-ai/cinatra#6415): the one step that is
  // declared optional here is the web reading child, and nothing that publishes, writes or asks a person is.
  const declared = Object.entries(refs).filter(([, c]) => c.metadata?.cinatra?.optional !== undefined);
  assert.deepEqual(declared.map(([id]) => id), ["website_flow"]);
  const step = refs.website_flow;
  assert.equal(step.component_type, "FlowNode");
  assert.equal(step.metadata.cinatra.riskClass, "read_only");
  assert.notEqual(step.metadata.cinatra.requiresApproval, true);
  assert.equal(step.metadata.cinatra.publishes, false);
  const optional = step.metadata.cinatra.optional;
  assert.deepEqual(Object.keys(optional).sort(), ["defaults", "reason", "tolerates"]);
  assert.deepEqual(optional.tolerates, ["could_not_run", "reported_failure"]);
  assert.deepEqual(optional.defaults, { items: [] });
  assert.ok(typeof optional.reason === "string" && optional.reason.length >= 1 && optional.reason.length <= 200);
  // The default is an output the child declares and satisfies its schema; it is the one output a data edge reads.
  const items = refs[READER_COPY].outputs.find((o) => o.title === "items");
  assert.equal(items.type, "array");
  const read = oas.data_flow_connections.filter((e) => refOf(e.source_node) === "website_flow").map((e) => e.source_output);
  assert.deepEqual(read, ["items"]);
  // Exactly one next step, as the declaration needs.
  assert.deepEqual(
    oas.control_flow_connections.filter((e) => refOf(e.from_node) === "website_flow").map((e) => refOf(e.to_node)),
    ["website_cues_text_wrap"],
  );
  // The child's own steps are reads: no step inside it publishes or asks a person.
  for (const c of Object.values(refs[READER_COPY].$referenced_components)) {
    assert.notEqual(c.metadata?.cinatra?.publishes, true, `${c.id} publishes`);
    assert.ok(!/Input|Wait/.test(c.component_type), `${c.id} waits for a person or a trigger`);
  }
});

test("a page read that could not run, or ran and reported it could not do its work, gives no cues and the run goes on to the image step", () => {
  for (const failure of [COULD_NOT_RUN, REPORTED_FAILURE]) {
    const { cues, reads, stopped } = run("https://example.com", () => failure);
    assert.equal(stopped, undefined, `${KIND_OF.get(failure)} stops the run`);
    assert.equal(reads.length, 1);
    assert.equal(cues, "", `${KIND_OF.get(failure)} gives no cues, so the prompt carries the no-cues line`);
  }
});

test("a kind of failure the step does not declare still stops the run (the trace follows the declaration, not a blanket catch)", () => {
  const saved = refs.website_flow.metadata.cinatra.optional.tolerates;
  refs.website_flow.metadata.cinatra.optional.tolerates = ["could_not_run"];
  try {
    assert.equal(run("https://example.com", () => REPORTED_FAILURE).stopped, "website_flow");
    assert.equal(run("https://example.com", () => COULD_NOT_RUN).stopped, undefined);
  } finally {
    refs.website_flow.metadata.cinatra.optional.tolerates = saved;
  }
});

test("a company address: the page is read once, for the four cues the old code read, and they reach the image step", () => {
  const { cues, reads } = run(" https://example.com/ ", () => ({
    items: [
      {
        sourceUrl: "https://example.com/",
        pageTitle: "  Example \n Company ",
        metaDescription: " We build calm software. ",
        themeColor: " #0a5cff ",
        visibleTextSample: `Welcome   to\nExample. ${"x".repeat(900)}`,
      },
    ],
    sourceUrls: ["https://example.com/"],
    extractionNotes: "One page read.",
    failures: [],
  }));
  assert.equal(reads.length, 1);
  assert.deepEqual(reads[0].seedUrls, ["https://example.com/"], "the one seed is the trimmed company address");
  assert.deepEqual(Object.keys(reads[0].outputSchema.properties).sort(), [
    "metaDescription",
    "pageTitle",
    "themeColor",
    "visibleTextSample",
  ]);
  assert.match(reads[0].instructions, /theme-color meta tag/);
  assert.match(reads[0].instructions, /first 800 characters/);
  assert.equal(reads[0].cinatra_run_id, "run-1");
  const sample = `Welcome to Example. ${"x".repeat(900)}`.slice(0, 800);
  assert.equal(
    cues,
    [
      "Website page title: Example Company",
      "Website meta description: We build calm software.",
      "Website theme color: #0a5cff",
      `Visible website text sample: ${sample}`,
    ].join("\n"),
  );
});

test("only the cues the page gave are written", () => {
  const { cues } = run("https://example.com", () => ({ items: [{ sourceUrl: "https://example.com", pageTitle: "Example" }] }));
  assert.equal(cues, "Website page title: Example");
});

test("a page that cannot be read gives no cues, and the run goes on to the image step", () => {
  const { cues, reads } = run("https://example.com", () => ({
    items: [],
    failures: [{ url: "https://example.com", error: "404 Not Found" }],
  }));
  assert.equal(reads.length, 1);
  assert.equal(cues, "");
});

test("no company address: nothing is read, and the image step gets no cues (its prompt then carries the fallback line)", () => {
  for (const url of ["", "   ", "example.com", "ftp://example.com", "javascript:alert(1)"]) {
    const { cues, reads } = run(url);
    assert.equal(reads.length, 0, `${JSON.stringify(url)} is not read`);
    assert.equal(cues, "", `${JSON.stringify(url)} gives no cues`);
  }
});

test("the embedded image step declares the cues, passes them to its own step, and carries the old sentence", () => {
  const sub = refs[refOf(refs.image_flow.subflow)];
  const canon = { title: "websiteStyleCues", type: "string", default: "" };
  assert.deepEqual(sub.inputs.filter((i) => i.title === "websiteStyleCues"), [canon]);
  const start = sub.$referenced_components["blog-image-generator-agent__start"];
  assert.deepEqual(start.inputs.filter((i) => i.title === "websiteStyleCues"), [canon]);
  assert.ok(start.metadata.cinatra.hidden.includes("websiteStyleCues"));
  const generate = sub.$referenced_components["blog-image-generator-agent__generate"];
  assert.deepEqual(generate.inputs.filter((i) => i.title === "websiteStyleCues"), [canon]);
  const edge = sub.data_flow_connections.filter(
    (e) => refOf(e.destination_node) === "blog-image-generator-agent__generate" && e.destination_input === "websiteStyleCues",
  );
  assert.equal(edge.length, 1);
  assert.equal(refOf(edge[0].source_node), "blog-image-generator-agent__start");
  assert.ok(generate.data.system.includes(`## The company's website\n${OLD_SENTENCE} `));
  assert.ok(
    generate.data.system.includes(
      'when it is empty, this line word for word: "Website style cues: unavailable, use a tasteful modern website hero style."',
    ),
    "with no cues the prompt carries the old code's fallback line",
  );
  assert.equal(sub.metadata.cinatra.packageVersion, "0.1.10", "the copy is labelled with the generator version it equals");
  assert.ok(generate.data.user.includes("{{ websiteStyleCues }}"));
  const into = oas.data_flow_connections.filter(
    (e) => refOf(e.destination_node) === "image_flow" && e.destination_input === "websiteStyleCues",
  );
  assert.equal(into.length, 1, "one edge hands the cues to the image step");
  assert.equal(refOf(into[0].source_node), "website_cues_text");
});
