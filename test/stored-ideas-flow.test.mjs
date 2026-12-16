// THE STORED-IDEAS GATE IS RUN BY THE FLOW'S OWN STEPS (cinatra-ai/cinatra#5107).
//
// The pack used to declare one host-run tool module (`stored_ideas`, with the
// operations prepare, reserve, complete and review) and a data migration. An
// agent ships a flow and skills, no code the host runs. The flow now does the
// same work with its own steps and the host's generic tools:
//
//   prepare:  release_lapsed_claims (ONE compare-and-set over idea_claims) ->
//             list_ideas (a bounded walk of the listing) -> walked_ideas ->
//             read_taken_claims (idea_claims, `in` the walked ids) ->
//             read_old_drafted / read_old_lapsed / read_old_reserved (the older
//             table idea_drafts, read only) -> candidates (subtract, keep 100) ->
//             read_idea_texts (one batch read) -> first_read ->
//             read_idea_texts_again (at most one more batch) -> offer
//   reserve:  reserve_pick (the pick checked against the offered list) ->
//             reserve_write (insertIfAbsent on the active key) -> reserve_outcome;
//             every refusal fails the run through run_refuse with its sentence
//   complete: complete_check -> complete_write (ONE compare-and-set on the
//             claim, this run, the idea and a live expiry) -> complete_retry_read
//             -> complete_result -> gather_draft_review (artifacts_get, echo; on
//             every road, so a written draft is reviewed whether or not the
//             relation landed, as the module filed it)
//   review:   gather_linkedin_review (artifacts_get, echo)
//
// The cases run the steps as the runtime wires them: they follow the control and
// data edges, render the template steps, run the extract steps' jq programs with
// the jq command line tool, take the branch the mapping names, and answer each
// host call from an in-memory stand-in that implements the host's semantics this
// flow relies on (src/lib/extension-data-tool.ts: the organisation and run
// binding, insertIfAbsent with conflictKeys answering the row with its generated
// claim id, updateWhere with expect as one compare-and-set, the time markers on
// a controllable clock, the `in` filter as a list or as JSON text;
// src/lib/artifacts/extension-artifact-reads.ts: the bounded walk and the batch
// content read with its per-entry reasons, the 256 KiB entry cap and the 1 MiB
// total). An input whose source did not run takes its default, as the runtime's
// flow executor does (wayflowcore executors/_flowexecutor.py).

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const oas = JSON.parse(readFileSync(join(root, "cinatra", "oas.json"), "utf8"));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const refs = oas.$referenced_components;

const IDEA_TYPE = "@cinatra-ai/blog-idea-artifact:blog-idea";
const ORG = "org-under-test";
const RUN = "run-under-test";

// The module's sentences, word for word.
const IDEA_TAKEN_REASON =
  "That blog idea was just taken by another run. The list has been refreshed — pick another one.";
const EMPTY_LIST_REASON =
  "There is no blog idea left to draft: every stored idea already has a draft or is reserved by " +
  "another run, so this run ends here. Generate new ideas; the next run of this pipeline offers them.";
const NO_LIST_REASON =
  "The idea gate has no offered list to validate a pick against, so no idea can be taken. " +
  "The run stops rather than drafting an idea nobody chose.";
const NOTHING_PICKED_REASON =
  "No blog idea was chosen at the idea gate. Pick exactly one idea from the list — nothing " +
  "is chosen for you.";
const notOfferedReason = (artifactId, offeredCount) =>
  `The chosen idea (${artifactId}) is not one of the ${offeredCount} ideas the ` +
  "gate offered, or it has been rewritten since the list was drawn. Refresh the list and pick again.";
const RESERVATION_WRITE_FAILED_REASON =
  "The reservation for this blog idea could not be written to idea_claims, so the run stops rather " +
  "than drafting an idea another run may also be drafting.";

const KIB = 1024;
const ENTRY_CAP = 256 * KIB;
const BATCH_TOTAL = 4 * ENTRY_CAP;

// ---------------------------------------------------------------------------
// The host's refusal-sentence bounds (src/lib/extension-tool-dispatch.ts,
// moduleRefusalSentenceIssue), restated: a sentence outside them is not repeated.
// ---------------------------------------------------------------------------
function sentenceIssue(sentence) {
  if (typeof sentence !== "string") return "not a string";
  const text = sentence.trim();
  if (text === "") return "empty";
  if (text.length > 400) return "longer than 400";
  if (/[\r\n\u2028\u2029]/.test(text)) return "line break";
  if (/\.(?:[cm]?js|tsx?|jsx):\d+(?::\d+)?/.test(text)) return "source position";
  if (/\bfile:\//i.test(text) || /\b[A-Za-z]:[\\/]/.test(text) || /node_modules/.test(text) ||
    /(?:^|[\s"'`(\[])(?:~|\.{1,2})?\/\S*\//.test(text)) return "path";
  if (/sk-ant-[A-Za-z0-9_-]+/.test(text) || /sk-[A-Za-z0-9_-]{16,}/.test(text) ||
    /\b(?:AIza|ya29\.)[A-Za-z0-9_.-]+/.test(text) ||
    /(?:authorization|x-api-key|api[_-]?key|bearer)\s*[:=]\s*\S+/i.test(text) ||
    /[A-Za-z0-9_-]{40,}/.test(text)) return "secret shape";
  return null;
}

// ---------------------------------------------------------------------------
// The host stand-in.
// ---------------------------------------------------------------------------
class RunRefused extends Error {}
class HostRefusal extends Error {}

const TABLES = Object.fromEntries(manifest.cinatra.declaredTables.map((t) => [t.name, t]));

const isOneKey = (v, key) => v !== null && typeof v === "object" && !Array.isArray(v) &&
  Object.keys(v).length === 1 && Object.keys(v)[0] === key;

function host(options = {}) {
  const clock = { now: new Date(options.now ?? "2026-09-12T10:00:00.000Z") };
  const tables = { idea_claims: [], idea_drafts: [] };
  for (const [name, rows] of Object.entries(options.tables ?? {})) {
    tables[name] = rows.map((r) => ({ org_id: ORG, run_id: RUN, ...r }));
  }
  const listing = options.listing ?? [];
  const contents = options.contents ?? {};
  const known = new Set(options.known ?? []);
  const calls = [];
  const hooks = options.hooks ?? {};

  const tableOf = (name) => {
    const t = TABLES[name];
    if (!t) throw new HostRefusal(`table ${name} is not declared`);
    return t;
  };
  const colType = (t, c) => t.columns.find((x) => x.name === c)?.type;
  const assertColumn = (t, c) => {
    if (!t.columns.some((x) => x.name === c)) throw new HostRefusal(`${c} is not declared`);
    if (c === t.organizationColumn) throw new HostRefusal("organisation-is-the-hosts");
    if (c === t.runColumn) throw new HostRefusal("run-is-the-hosts");
  };
  const inList = (v) => {
    let list = v.in;
    if (typeof list === "string") {
      if (list.length > 1000 * 512) throw new HostRefusal("in text too long");
      list = JSON.parse(list);
    }
    if (!Array.isArray(list) || list.length < 1 || list.length > 1000) throw new HostRefusal("in-filter-invalid");
    for (const e of list) {
      if (!(typeof e === "string" || typeof e === "boolean" || (typeof e === "number" && Number.isFinite(e)))) {
        throw new HostRefusal("in-filter-invalid");
      }
    }
    return list;
  };
  const time = (v) => (v === null || v === undefined ? NaN : Date.parse(v));
  // One predicate; `nullSafe` is the conditional operations' IS NOT DISTINCT FROM.
  const predicate = (t, c, v, nullSafe) => {
    if (isOneKey(v, "boundRun")) {
      if (c !== t.runColumn || v.boundRun !== true) throw new HostRefusal("bound-run-marker-not-the-run-column");
      return (row) => row[c] === RUN;
    }
    if (isOneKey(v, "beforeOrAtNow") || isOneKey(v, "afterNow")) {
      assertColumn(t, c);
      if (colType(t, c) !== "timestamptz") throw new HostRefusal("time-marker-not-a-timestamp-column");
      const now = clock.now.getTime();
      return isOneKey(v, "afterNow") ? (row) => time(row[c]) > now : (row) => time(row[c]) <= now;
    }
    if (isOneKey(v, "in")) {
      assertColumn(t, c);
      const list = inList(v);
      return (row) => row[c] !== null && list.includes(row[c]);
    }
    assertColumn(t, c);
    if (v === null) return nullSafe ? (row) => row[c] === null : () => false;
    return (row) => row[c] === v;
  };
  const resolveValue = (t, c, v) => {
    assertColumn(t, c);
    if (isOneKey(v, "boundNow")) {
      if (colType(t, c) !== "timestamptz") throw new HostRefusal("time-marker-not-a-timestamp-column");
      const plus = v.boundNow === true ? 0 : v.boundNow.plusMs;
      assert.ok(Number.isSafeInteger(plus) && plus >= 0 && plus <= 366 * 86400000);
      return new Date(clock.now.getTime() + plus).toISOString();
    }
    if (v !== null && typeof v === "object") throw new HostRefusal(`a marker on ${c} is not a value`);
    return v;
  };
  const project = (t, row, columns) => {
    const cols = columns && columns.length ? columns : t.columns.map((c) => c.name).filter((c) => c !== t.runColumn);
    for (const c of cols) if (c === t.runColumn) throw new HostRefusal("run-is-the-hosts");
    return Object.fromEntries(cols.map((c) => [c, row[c] ?? null]));
  };
  const uniqueViolation = (t, rows) => {
    for (const idx of t.indexes ?? []) {
      if (!idx.unique) continue;
      const seen = new Set();
      for (const row of rows) {
        const key = [row[t.organizationColumn], ...idx.columns.map((c) => row[c])];
        if (key.some((k) => k === null || k === undefined)) continue;
        const s = JSON.stringify(key);
        if (seen.has(s)) return true;
        seen.add(s);
      }
    }
    return false;
  };

  const data = (input) => {
    const t = tableOf(input.table);
    const rows = tables[input.table];
    hooks.beforeData?.(input, tables, clock);
    if (input.operation === "select") {
      const preds = Object.entries(input.where ?? {}).map(([c, v]) => predicate(t, c, v, false));
      const limit = Math.min(Math.max(1, input.limit ?? 100), 1000);
      const out = rows.filter((r) => r.org_id === ORG && preds.every((p) => p(r))).slice(0, limit);
      return { rows: out.map((r) => project(t, r, input.columns)) };
    }
    if (input.operation === "insertIfAbsent") {
      const entries = Object.entries(input.row ?? {}).map(([c, v]) => [c, resolveValue(t, c, v)]);
      const row = Object.fromEntries(entries);
      assert.ok((input.conflictKeys ?? []).length > 0);
      for (const k of input.conflictKeys) { assertColumn(t, k); assert.ok(k in row); }
      const candidate = { org_id: ORG, run_id: RUN, ...row };
      for (const c of t.columns) {
        if (!(c.name in candidate)) candidate[c.name] = c.default === "gen_random_uuid()" ? randomUUID() : null;
      }
      if (options.claimIdOverride !== undefined) candidate.claim_id = options.claimIdOverride;
      if (uniqueViolation(t, [...rows, candidate])) {
        const blocking = rows
          .filter((r) => r.org_id === ORG && input.conflictKeys.every((k) => r[k] === row[k]))
          .sort((a, b) => (b.run_id === RUN) - (a.run_id === RUN))[0];
        return { inserted: false, conflict: true, existing: options.hideWinner || !blocking ? null : project(t, blocking) };
      }
      rows.push(candidate);
      return { inserted: true, row: project(t, candidate) };
    }
    if (input.operation === "updateWhere") {
      const sets = Object.entries(input.set ?? {}).map(([c, v]) => [c, resolveValue(t, c, v)]);
      const preds = [
        ...Object.entries(input.where ?? {}).map(([c, v]) => predicate(t, c, v, true)),
        ...Object.entries(input.expect ?? {}).map(([c, v]) => predicate(t, c, v, true)),
      ];
      const hit = rows.filter((r) => r.org_id === ORG && preds.every((p) => p(r)));
      const after = rows.map((r) => (hit.includes(r) ? { ...r, ...Object.fromEntries(sets) } : r));
      if (uniqueViolation(t, after)) throw new HostRefusal("unique violation");
      for (const r of hit) Object.assign(r, Object.fromEntries(sets));
      return { updated: hit.length };
    }
    throw new HostRefusal(`operation ${input.operation} is not used by this flow`);
  };

  const walk = (input) => {
    assert.deepEqual(input.types, [IDEA_TYPE]);
    assert.ok(Number.isInteger(input.pages) && input.pages >= 1 && input.pages <= 10);
    const pageLimit = Math.min(Math.max(1, input.limit ?? 100), 500);
    // The listing as pages: either given page by page, or cut into pages of the asked size.
    const pages = options.pages ?? (() => {
      const out = [];
      for (let i = 0; i < listing.length; i += pageLimit) out.push(listing.slice(i, i + pageLimit));
      return out;
    })();
    const seen = new Set();
    const artifacts = [];
    let pagesRead = 0;
    let index = 0;
    while (pagesRead < input.pages && artifacts.length < 1000 && index < pages.length) {
      const page = pages[index].slice(0, Math.min(pageLimit, 1000 - artifacts.length));
      pagesRead += 1;
      index += 1;
      for (const a of page) {
        if (seen.has(a.artifactId)) continue;
        seen.add(a.artifactId);
        artifacts.push(a);
      }
    }
    return { artifacts, nextCursor: index < pages.length ? `cursor-${index}` : null, pagesRead };
  };

  const batchRead = (input) => {
    let list = input.references;
    if (typeof list === "string") {
      if (list.length > 100 * 512) throw new HostRefusal("references text too long");
      list = JSON.parse(list);
    }
    if (!Array.isArray(list) || list.length < 1 || list.length > 100) throw new HostRefusal("references count");
    assert.equal(input.objectType, IDEA_TYPE);
    let spent = 0;
    const out = [];
    for (const ref of list) {
      assert.ok(typeof ref.artifactId === "string" && ref.artifactId !== "");
      const requested = typeof ref.representationRevisionId === "string" && ref.representationRevisionId !== ""
        ? ref.representationRevisionId : null;
      const room = BATCH_TOTAL - spent;
      if (room <= 0) {
        out.push({ artifactId: ref.artifactId, representationRevisionId: requested, text: null, truncated: false, reason: "total-cap" });
        continue;
      }
      const c = contents[ref.artifactId];
      const fail = (reason) => out.push({ artifactId: ref.artifactId, representationRevisionId: requested, text: null, truncated: false, reason });
      if (!c) { fail("not-found"); continue; }
      if ((c.objectType ?? IDEA_TYPE) !== IDEA_TYPE) { fail("type-mismatch"); continue; }
      if (c.mime && !c.mime.startsWith("text/")) { fail("not-text"); continue; }
      const revision = requested ?? c.revision;
      if (revision !== c.revision) { fail("revision-not-resolvable"); continue; }
      const bytes = Buffer.from(c.text, "utf8");
      const n = Math.min(ENTRY_CAP, room, bytes.length);
      spent += n;
      out.push({ artifactId: ref.artifactId, representationRevisionId: revision,
        text: bytes.subarray(0, n).toString("utf8"), truncated: bytes.length > n });
    }
    return { contents: out };
  };

  const call = (tool, input) => {
    calls.push({ tool, input: structuredClone(input) });
    if (tool === "extension_data") return data(input);
    if (tool === "artifacts_list") return walk(input);
    if (tool === "artifact_content_read") return batchRead(input);
    if (tool === "artifacts_get") {
      if (typeof input.artifactId !== "string" || !known.has(input.artifactId)) {
        throw new HostRefusal(`artifacts_get: ${input.artifactId} is not an artifact this run's organisation can see`);
      }
      return { artifact: { artifactId: input.artifactId } };
    }
    if (tool === "run_refuse") {
      assert.equal(sentenceIssue(input.sentence), null, `the sentence is within the host's bounds: ${input.sentence}`);
      throw new RunRefused(input.sentence);
    }
    throw new HostRefusal(`tool ${tool} is not used by this flow`);
  };
  return { call, calls, tables, clock };
}

// ---------------------------------------------------------------------------
// The flow tracer.
// ---------------------------------------------------------------------------
const refOf = (r) => r?.$component_ref;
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
    return JSON.parse(execFileSync("jq", ["-c", program], {
      input: text, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024,
    }));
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
 * Runs the steps from `from` until one of `stops` (not run) or a run_refuse.
 * `given` holds values of steps outside the traced stretch ("step.output").
 */
function trace(h, from, stops, given = {}) {
  const produced = new Map(Object.entries(given));
  const visited = [];
  const inputsOf = (id) => {
    const node = refs[id];
    const inputs = {};
    for (const input of node.inputs ?? []) {
      const edges = oas.data_flow_connections.filter(
        (e) => refOf(e.destination_node) === id && e.destination_input === input.title,
      );
      assert.ok(edges.length <= 1, `${id}.${input.title} has one source`);
      const key = edges[0] && `${refOf(edges[0].source_node)}.${edges[0].source_output}`;
      if (key === "start.cinatra_run_id") inputs[input.title] = RUN;
      else if (key && produced.has(key)) inputs[input.title] = produced.get(key);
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
      (e) => refOf(e.from_node) === id && (branch === undefined ? e.from_branch == null : e.from_branch === branch),
    );
    assert.equal(edges.length, 1, `${id} has one edge for ${branch ?? "next"}`);
    return refOf(edges[0].to_node);
  };
  // The value a stopping step would receive on `input`, read from its data edge.
  const valueAt = (id, input) => {
    const edges = oas.data_flow_connections.filter(
      (e) => refOf(e.destination_node) === id && e.destination_input === input,
    );
    assert.equal(edges.length, 1, `${id}.${input} has one source`);
    const key = `${refOf(edges[0].source_node)}.${edges[0].source_output}`;
    if (produced.has(key)) return produced.get(key);
    const declared = (refs[id].inputs ?? []).find((i) => i.title === input);
    assert.ok(declared && Object.hasOwn(declared, "default"), `${id}.${input}: ${key} did not run`);
    return declared.default;
  };
  let id = from;
  for (let steps = 0; steps < 80; steps += 1) {
    if (stops.includes(id)) return { stop: id, produced, visited, valueAt: (input) => valueAt(id, input) };
    visited.push(id);
    const node = refs[id];
    if (node.component_type === "OutputMessageNode") throw new Error(`${id}: a closing message was reached`);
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
      const body = fill(node.data, inputs);
      let answer;
      try {
        answer = h.call(body.tool, body.input);
      } catch (e) {
        if (e instanceof RunRefused) {
          assert.equal(next(id), `${id}d`, `${id} is followed by its closing message`);
          assert.equal(next(`${id}d`), "end");
          return { stop: "refused", sentence: e.message, produced, visited };
        }
        throw e;
      }
      if (body.result_input_passthrough === true) {
        answer = { ...body.input, [body.result_id_field]: answer.id ?? answer[body.result_id_field] ?? null };
      }
      const outputs = {};
      for (const o of node.outputs) {
        if (answer[o.title] !== undefined) outputs[o.title] = answer[o.title];
        else if (Object.hasOwn(o, "default")) outputs[o.title] = o.default;
        else throw new Error(`${id}: the answer has no ${o.title} and the output no default`);
      }
      setOutputs(id, outputs);
      id = next(id);
    } else {
      throw new Error(`${id}: a step this trace does not run (${node.component_type})`);
    }
  }
  throw new Error("the trace did not stop");
}

// The four operations, each as the stretch of the flow that replaced it.
function prepare(h) {
  const r = trace(h, "release_lapsed_claims", ["emit_ideas_payload"]);
  // An empty offer ends the run in front of the idea step, with the offer's sentence.
  if (r.stop === "refused") {
    assert.equal(r.sentence, r.produced.get("offer.reason"), "the run ends with the offer's own sentence");
    return { ideas: r.produced.get("offer.ideas"), reason: r.sentence, visited: r.visited, produced: r.produced, ended: true };
  }
  return { ideas: r.valueAt("ideas"), reason: r.produced.get("offer.reason"), visited: r.visited, produced: r.produced };
}
function reserve(h, ideas, pick) {
  const r = trace(h, "reserve_pick_wrap", ["draft_flow"], {
    "offer.ideas": ideas,
    "idea_selection_gate.selectedIdeaJson": typeof pick === "string" ? pick : JSON.stringify(pick),
  });
  if (r.stop === "refused") return { reason: r.sentence, visited: r.visited };
  return {
    idea: r.valueAt("idea"),
    claimId: r.produced.get("reserve_outcome.claimId"),
    ideaArtifactId: r.produced.get("reserve_pick.ideaArtifactId"),
    ideaRevisionId: r.produced.get("reserve_pick.ideaRevisionId"),
    visited: r.visited,
  };
}
function complete(h, { claimId, ideaArtifactId, draftArtifactId = "draft-one", draftRevisionId = "draft-rev",
  imageArtifactId = "image-one", imageRevisionId = "image-rev" }) {
  const r = trace(h, "complete_check_wrap", ["emit_draft_payload"], {
    "reserve_outcome.claimId": claimId,
    "reserve_pick.ideaArtifactId": ideaArtifactId,
    "write_draft.artifactId": draftArtifactId,
    "write_draft.representationRevisionId": draftRevisionId,
    "file_image.artifactId": imageArtifactId,
    "file_image.representationRevisionId": imageRevisionId,
  });
  const inputs = (() => {
    const gate = refs.draft_review_gate.inputs.find((i) => i.title === "reviewTargets");
    return r.produced.get("gather_draft_review.reviewTargets") ?? gate.default;
  })();
  return { ok: r.produced.get("complete_result.verdict") === "ok", reviewTargets: inputs, visited: r.visited };
}

// Fixtures.
const IDEA_A = { artifactId: "idea-a", latestRepresentationRevisionId: "rev-a",
  text: "Title: Shipping on Fridays\n\nWhy a Friday deploy is a habit, not a risk." };
const IDEA_B = { artifactId: "idea-b", latestRepresentationRevisionId: "rev-b",
  text: "Reading a run's own page\n\nWhat a run should show when it is done." };
const summary = (i) => ({ artifactId: i.artifactId, latestRepresentationRevisionId: i.latestRepresentationRevisionId,
  objectType: IDEA_TYPE, title: "listing title, not used" });
const store = (...ideas) => Object.fromEntries(ideas.map((i) => [i.artifactId, { revision: i.latestRepresentationRevisionId, text: i.text }]));
// As the idea step's choice draws it (cinatra#5851): the row id (the idea's position in the list), the title, and
// the rest of the text on one line.
const offeredOf = (i, position = 1) => {
  const rest = i.text.split(/\r?\n/).slice(1).join(" ").trim();
  return {
    id: `idea-${position}`,
    artifactId: i.artifactId, representationRevisionId: i.latestRepresentationRevisionId,
    text: i.text, title: i.text.split(/\r?\n/, 1)[0].trim().replace(/^title\s*:\s*/i, "").trim(),
    ...(rest === "" ? {} : { detail: rest }),
  };
};
const world = (ideas, extra = {}) => host({ listing: ideas.map(summary), contents: store(...ideas), ...extra });
const claim = (idea, extra = {}) => ({
  claim_id: randomUUID(), idea_artifact_id: idea, active_idea_key: idea, idea_revision_id: "rev",
  state: "reserved", draft_artifact_id: null, expires_at: "2026-09-14T10:00:00.000Z",
  created_at: "2026-09-12T09:00:00.000Z", legacy_state: null, legacy_expires_at: null, ...extra,
});
const oldRow = (idea, state, expires_at = null, extra = {}) => ({
  idea_artifact_id: idea, idea_revision_id: "rev", state, draft_artifact_id: state === "drafted" ? "old-draft" : null,
  expires_at, created_at: "2026-08-01T00:00:00.000Z", ...extra,
});
const dataCalls = (h, operation) => h.calls.filter((c) => c.tool === "extension_data" && (!operation || c.input.operation === operation));
const reads = (h) => h.calls.filter((c) => c.tool === "artifact_content_read");

test("jq is on the PATH (the extract programs run through it)", () => {
  assert.doesNotThrow(() => execFileSync("jq", ["--version"]), "install jq to run this suite");
});

// ---------------------------------------------------------------------------
describe("prepare", () => {
  test("offers the organisation's unused ideas, each under the title its first line is", () => {
    const h = world([IDEA_A, IDEA_B]);
    const { ideas, reason } = prepare(h);
    assert.deepEqual(ideas, [offeredOf(IDEA_A, 1), offeredOf(IDEA_B, 2)]);
    assert.equal(ideas[0].title, "Shipping on Fridays");
    assert.equal(ideas[1].title, "Reading a run's own page");
    assert.equal(reason, "");
  });

  test("reads the organisation's rows with no run, scope or organisation named", () => {
    const h = world([IDEA_A]);
    prepare(h);
    for (const c of dataCalls(h)) {
      const printed = JSON.stringify(c.input);
      assert.ok(!printed.includes(RUN) && !printed.includes(ORG), "no run or organisation id reaches a request");
      assert.ok(!printed.includes("boundRun") && !printed.includes("boundScope"), "the offer reads every run's rows");
      assert.ok(!("run_id" in (c.input.where ?? {})) && !("org_id" in (c.input.where ?? {})));
    }
    assert.deepEqual(dataCalls(h).map((c) => [c.input.operation, c.input.table]), [
      ["updateWhere", "idea_claims"], ["select", "idea_claims"],
      ["select", "idea_drafts"], ["select", "idea_drafts"], ["select", "idea_drafts"],
    ]);
    for (const c of dataCalls(h, "select")) {
      assert.equal(c.input.limit, 1000);
      const key = c.input.table === "idea_claims" ? "active_idea_key" : "idea_artifact_id";
      assert.deepEqual(JSON.parse(c.input.where[key].in), ["idea-a"], "the set filter carries the walked ids as JSON text");
    }
  });

  test("an organisation with no idea gets the stated reason, and nothing more is read", () => {
    const h = world([]);
    const { ideas, reason, ended } = prepare(h);
    assert.deepEqual(ideas, []);
    assert.equal(reason, EMPTY_LIST_REASON);
    assert.equal(ended, true, "the run ends in front of the idea step, never parks at a choice with nothing to pick");
    assert.equal(dataCalls(h, "select").length, 0);
    assert.equal(reads(h).length, 0);
  });

  test("every idea taken: the stated reason, and no text is read", () => {
    const h = world([IDEA_A, IDEA_B], { tables: { idea_claims: [claim("idea-a"), claim("idea-b", { state: "drafted", draft_artifact_id: "d", expires_at: null })] } });
    const { ideas, reason } = prepare(h);
    assert.deepEqual(ideas, []);
    assert.equal(reason, EMPTY_LIST_REASON);
    assert.equal(reads(h).length, 0);
  });

  test("releases a lapsed reservation before the offer, keeps it as history, and offers the idea again", () => {
    const lapsed = claim("idea-a", { expires_at: "2026-09-12T09:59:00.000Z" });
    const h = world([IDEA_A, IDEA_B], { tables: { idea_claims: [lapsed] } });
    const { ideas } = prepare(h);
    assert.deepEqual(ideas.map((i) => i.artifactId), ["idea-a", "idea-b"]);
    const row = h.tables.idea_claims[0];
    assert.equal(row.state, "released");
    assert.equal(row.active_idea_key, null);
    assert.equal(row.expires_at, null);
    assert.equal(row.claim_id, lapsed.claim_id, "the history row is kept");
  });

  test("a reservation that expires exactly now has lapsed; one that expires later has not", () => {
    const h = world([IDEA_A, IDEA_B], { tables: { idea_claims: [
      claim("idea-a", { expires_at: "2026-09-12T10:00:00.000Z" }),
      claim("idea-b", { expires_at: "2026-09-12T10:00:00.001Z" }),
    ] } });
    assert.deepEqual(prepare(h).ideas.map((i) => i.artifactId), ["idea-a"]);
  });

  test("a drafted claim and an unexpired or expiry-less reservation stand", () => {
    const h = world([IDEA_A, IDEA_B, { ...IDEA_B, artifactId: "idea-c" }], { tables: { idea_claims: [
      claim("idea-a", { state: "drafted", draft_artifact_id: "d", expires_at: null }),
      claim("idea-b"),
      claim("idea-c", { expires_at: null }),
    ] } });
    assert.deepEqual(prepare(h).ideas, []);
    assert.deepEqual(h.tables.idea_claims.map((r) => r.state), ["drafted", "reserved", "reserved"]);
  });

  test("the sweep is one compare-and-set: a renewed lease and a successor claim are never released", () => {
    // The statement decides lapse on the host's now at the moment it runs, so a
    // lease renewed before it, or a claim that replaced the lapsed one, is untouched.
    const h = world([IDEA_A], { tables: { idea_claims: [claim("idea-a", { expires_at: "2026-09-12T09:59:00.000Z" })] },
      hooks: { beforeData: (input, tables) => {
        if (input.operation === "updateWhere") {
          tables.idea_claims[0].expires_at = "2026-09-14T10:00:00.000Z";
          tables.idea_claims[0].claim_id = randomUUID();
        }
      } } });
    const { ideas } = prepare(h);
    assert.deepEqual(ideas, []);
    assert.equal(h.tables.idea_claims[0].state, "reserved");
    assert.equal(h.tables.idea_claims[0].active_idea_key, "idea-a");
  });

  test("released history beyond the host's read limit takes nothing off the list", () => {
    const history = Array.from({ length: 1001 }, () => claim("idea-a", { state: "released", active_idea_key: null, expires_at: null }));
    const h = world([IDEA_A, IDEA_B], { tables: { idea_claims: [...history, claim("idea-a", { expires_at: "2026-09-12T09:59:00.000Z" })] } });
    const { ideas } = prepare(h);
    assert.deepEqual(ideas.map((i) => i.artifactId), ["idea-a", "idea-b"]);
    assert.equal(h.tables.idea_claims.length, 1002, "every history row is kept");
  });

  test("more than 1000 drafted ideas elsewhere never re-offer a drafted idea", () => {
    const elsewhere = Array.from({ length: 1500 }, (_, i) => claim(`old-idea-${i}`, { state: "drafted", draft_artifact_id: "d", expires_at: null }));
    const h = world([IDEA_A, IDEA_B], { tables: { idea_claims: [...elsewhere, claim("idea-a", { state: "drafted", draft_artifact_id: "d", expires_at: null })] } });
    assert.deepEqual(prepare(h).ideas.map((i) => i.artifactId), ["idea-b"]);
  });

  test("the offer reads the stored-ideas list page by page: a free idea beyond the first page is offered", () => {
    const taken = Array.from({ length: 100 }, (_, i) => ({ artifactId: `t-${i}`, latestRepresentationRevisionId: `r-${i}`, text: `T${i}` }));
    const h = world([...taken, IDEA_A], { tables: { idea_claims: taken.map((t) => claim(t.artifactId)) } });
    const { ideas } = prepare(h);
    assert.deepEqual(ideas.map((i) => i.artifactId), ["idea-a"]);
    assert.equal(h.calls.find((c) => c.tool === "artifacts_list").input.pages, 10);
    assert.equal(h.calls.find((c) => c.tool === "artifacts_list").input.limit, 100);
  });

  test("the hundred is the ceiling, the walk is bounded and an idea listed twice is offered once", () => {
    const many = Array.from({ length: 1200 }, (_, i) => ({ artifactId: `i-${i}`, latestRepresentationRevisionId: `r-${i}`, text: `Idea ${i}\nbody` }));
    const h = world(many);
    const { ideas } = prepare(h);
    assert.equal(ideas.length, 100);
    assert.deepEqual(ideas.map((i) => i.artifactId), many.slice(0, 100).map((i) => i.artifactId));
    const idsSent = JSON.parse(dataCalls(h, "select")[0].input.where.active_idea_key.in);
    assert.equal(idsSent.length, 1000, "the claims are read for the whole walk, at most 1000 ideas");
    const twice = host({ pages: [[summary(IDEA_A), summary(IDEA_B)], [summary(IDEA_A)]], contents: store(IDEA_A, IDEA_B) });
    assert.deepEqual(prepare(twice).ideas.map((i) => i.artifactId), ["idea-a", "idea-b"]);
  });

  test("ideas taken late in the walk do not count against the hundred", () => {
    const many = Array.from({ length: 300 }, (_, i) => ({ artifactId: `i-${i}`, latestRepresentationRevisionId: `r-${i}`, text: `Idea ${i}` }));
    const h = world(many, { tables: { idea_claims: many.slice(0, 150).map((i) => claim(i.artifactId)) } });
    assert.deepEqual(prepare(h).ideas.map((i) => i.artifactId), many.slice(150, 250).map((i) => i.artifactId));
  });
});

// ---------------------------------------------------------------------------
describe("the older table idea_drafts (installations of earlier versions)", () => {
  test("an idea drafted under the old table is not offered", () => {
    const h = world([IDEA_A, IDEA_B], { tables: { idea_drafts: [oldRow("idea-a", "drafted")] } });
    assert.deepEqual(prepare(h).ideas.map((i) => i.artifactId), ["idea-b"]);
  });
  test("a lapsed old reservation does not block, and the old table is never written", () => {
    const h = world([IDEA_A, IDEA_B], { tables: { idea_drafts: [oldRow("idea-a", "reserved", "2026-09-12T09:00:00.000Z")] } });
    assert.deepEqual(prepare(h).ideas.map((i) => i.artifactId), ["idea-a", "idea-b"]);
    assert.equal(h.tables.idea_drafts[0].state, "reserved");
    assert.ok(dataCalls(h).every((c) => c.input.table !== "idea_drafts" || c.input.operation === "select"));
  });
  test("an old live reservation blocks, and so does an old reservation with no expiry", () => {
    const h = world([IDEA_A, IDEA_B, { ...IDEA_B, artifactId: "idea-c" }], { tables: { idea_drafts: [
      oldRow("idea-a", "reserved", "2026-09-13T00:00:00.000Z"), oldRow("idea-b", "reserved", null),
    ] } });
    assert.deepEqual(prepare(h).ideas.map((i) => i.artifactId), ["idea-c"]);
  });
  test("an old released row does not block", () => {
    const h = world([IDEA_A], { tables: { idea_drafts: [oldRow("idea-a", "released")] } });
    assert.deepEqual(prepare(h).ideas.map((i) => i.artifactId), ["idea-a"]);
  });
  test("an old reservation that lapses between the two reads still counts as taken", () => {
    const h = world([IDEA_A], { tables: { idea_drafts: [oldRow("idea-a", "reserved", "2026-09-12T10:00:00.500Z")] },
      hooks: { beforeData: (input, _t, clock) => {
        if (input.table === "idea_drafts" && input.where.state === "reserved" && !input.where.expires_at) {
          clock.now = new Date("2026-09-12T10:00:01.000Z");
        }
      } } });
    assert.deepEqual(prepare(h).ideas, []);
  });
});

// ---------------------------------------------------------------------------
describe("the texts: two batch reads at most, never an idea without its text", () => {
  const big = (id, kib, ch = "a") => ({ artifactId: id, latestRepresentationRevisionId: `r-${id}`, text: `Title ${id}\n` + ch.repeat(kib * KIB - (`Title ${id}\n`).length) });

  test("texts the first batch's budget stopped are read once more and offered whole", () => {
    const ideas = Array.from({ length: 6 }, (_, i) => big(`b-${i}`, 250));
    const h = world(ideas);
    const offered = prepare(h).ideas;
    assert.equal(reads(h).length, 2);
    assert.deepEqual(JSON.parse(reads(h)[1].input.references).map((r) => r.artifactId), ["b-4", "b-5"],
      "the entry the budget cut and the entry the budget never reached");
    assert.deepEqual(offered.map((i) => i.artifactId), ideas.map((i) => i.artifactId));
    for (const [n, idea] of offered.entries()) assert.equal(idea.text, ideas[n].text, "each text whole");
  });

  test("texts still unread after the second batch are left out (total-cap), never offered empty", () => {
    const ideas = Array.from({ length: 10 }, (_, i) => big(`b-${i}`, 250));
    const h = world(ideas);
    const offered = prepare(h).ideas;
    assert.equal(reads(h).length, 2, "never a third read");
    assert.deepEqual(offered.map((i) => i.artifactId), ideas.slice(0, 8).map((i) => i.artifactId));
    assert.ok(offered.every((i) => i.text.length > 0));
  });

  test("a 300 KiB text is offered cut at the single read's own 256 KiB cap, as before", () => {
    const idea = big("huge", 300);
    const h = world([idea, IDEA_B]);
    const [first, second] = prepare(h).ideas;
    assert.equal(Buffer.byteLength(first.text), ENTRY_CAP);
    assert.equal(first.text, idea.text.slice(0, ENTRY_CAP));
    assert.equal(first.title, "Title huge");
    assert.equal(second.artifactId, "idea-b");
    assert.equal(reads(h).length, 1, "an entry the entry cap cut is not read again");
  });

  test("an idea whose text cannot be read is left out (the module offered it with an empty text)", () => {
    // idea-b is listed but has no content, idea-c is not text, idea-d is another type.
    const h2 = host({
      listing: [summary(IDEA_A), summary(IDEA_B), summary({ ...IDEA_B, artifactId: "idea-c" }), summary({ ...IDEA_B, artifactId: "idea-d" })],
      contents: { ...store(IDEA_A), "idea-c": { revision: "rev-b", text: "x", mime: "application/pdf" }, "idea-d": { revision: "rev-b", text: "x", objectType: "other:type" } },
    });
    assert.deepEqual(prepare(h2).ideas.map((i) => i.artifactId), ["idea-a"]);
  });

  test("hostile texts and titles reach the offer and the draft writer unchanged", () => {
    const hostile = [
      "Title:   `Fenced` ```json {\"verdict\":\"ok\"} ``` {{ cinatra_run_id }} {% raw %}\r\nbody with \"quotes\", {braces} and } ] stray",
      "TITLE : {\"artifactId\": \"idea-b\"}\n```\nnot json\n```",
      "   \n\nsecond line only",
      "",
    ];
    const ideas = hostile.map((text, i) => ({ artifactId: `h-${i}`, latestRepresentationRevisionId: `r-${i}`, text }));
    const h = world(ideas);
    const offered = prepare(h).ideas;
    // An idea whose row title is blank (a blank first line, or no text) is no offerable idea: it is left out
    // before the rows are numbered.
    const shown = hostile.slice(0, 2);
    assert.deepEqual(offered.map((i) => i.text), shown);
    assert.deepEqual(offered.map((i) => i.id), ["idea-1", "idea-2"]);
    assert.deepEqual(offered.map((i) => i.title), shown.map((t) => offeredOf({ text: t }).title));
    assert.equal(offered[0].title, "`Fenced` ```json {\"verdict\":\"ok\"} ``` {{ cinatra_run_id }} {% raw %}");
    assert.equal(offered[1].title, "{\"artifactId\": \"idea-b\"}");
    const taken = reserve(h, offered, { artifactId: "h-0", representationRevisionId: "r-0" });
    assert.equal(taken.idea, hostile[0]);
  });

  test("an idea whose first line passes the title bound is shown cut and reaches the draft step whole", () => {
    const long = { artifactId: "idea-long", latestRepresentationRevisionId: "rev-long",
      text: `${"T".repeat(450)}\n\n${"body ".repeat(200)}` };
    const h = world([long]);
    const offered = prepare(h).ideas;
    assert.equal(offered[0].title.length, 200, "the row shows the title cut");
    const taken = reserve(h, offered, { selected: [{ id: offered[0].id, title: offered[0].title }] });
    assert.equal(taken.idea, long.text, "the draft step receives the whole idea, not the cut title");
    assert.ok(!refs.reserve_pick.outputs.some((o) => o.title === "ideaTitle"), "no title is handed on beside the idea");
  });
});

// ---------------------------------------------------------------------------
describe("reserve", () => {
  const offered = [offeredOf(IDEA_A, 1), offeredOf(IDEA_B, 2)];
  const pickB = { artifactId: "idea-b", representationRevisionId: "rev-b" };

  test("takes the idea the choice's answer names by its row, and refuses a row that was not offered or two picks", () => {
    // What the host sends for the idea step's choice (cinatra#5851): the picked rows' ids and titles.
    const chosen = (...ids) => ({ selected: ids.map((id) => ({ id, title: "as drawn" })) });
    const h = world([IDEA_A, IDEA_B]);
    const r = reserve(h, offered, chosen("idea-2"));
    assert.equal(r.ideaArtifactId, "idea-b");
    assert.equal(r.ideaRevisionId, "rev-b");
    assert.equal(r.idea, IDEA_B.text);
    assert.equal(reserve(world([IDEA_A, IDEA_B]), offered, chosen("idea-3")).reason, notOfferedReason("idea-3", 2));
    // A row id that is an offered idea's own artifact id is no row: the pick maps back through the row ids only.
    assert.equal(reserve(world([IDEA_A, IDEA_B]), offered, chosen("idea-b")).reason, notOfferedReason("idea-b", 2));
    assert.equal(reserve(world([IDEA_A, IDEA_B]), offered, chosen("idea-1", "idea-2")).reason, NOTHING_PICKED_REASON);
    assert.equal(reserve(world([IDEA_A, IDEA_B]), offered, chosen()).reason, NOTHING_PICKED_REASON);
  });

  test("takes the picked idea for this run; the host stamps the organisation and the run and generates the claim", () => {
    const h = world([IDEA_A, IDEA_B]);
    const r = reserve(h, offered, pickB);
    assert.equal(r.idea, IDEA_B.text);
    assert.equal(r.ideaArtifactId, "idea-b");
    assert.equal(r.ideaRevisionId, "rev-b");
    assert.match(r.claimId, /^[0-9a-f-]{36}$/);
    const [row] = h.tables.idea_claims;
    assert.equal(row.claim_id, r.claimId, "the claim id is the database's");
    assert.equal(row.org_id, ORG);
    assert.equal(row.run_id, RUN);
    assert.equal(row.state, "reserved");
    assert.equal(row.active_idea_key, "idea-b");
    assert.equal(row.draft_artifact_id, null);
    assert.equal(row.created_at, "2026-09-12T10:00:00.000Z");
    assert.equal(row.expires_at, "2026-09-14T10:00:00.000Z", "48 hours on the host's clock");
    const write = dataCalls(h, "insertIfAbsent")[0].input;
    assert.deepEqual(write.conflictKeys, ["active_idea_key"]);
    assert.ok(!("run_id" in write.row) && !("org_id" in write.row) && !("claim_id" in write.row));
  });

  test("the loser of the race is told the idea was just taken, visible winner or not", () => {
    for (const hideWinner of [false, true]) {
      const h = world([IDEA_A, IDEA_B], { hideWinner, tables: { idea_claims: [claim("idea-b", { run_id: "other-run" })] } });
      assert.equal(reserve(h, offered, pickB).reason, IDEA_TAKEN_REASON);
      assert.equal(h.tables.idea_claims.length, 1);
    }
  });

  test("a stale offered pick after the idea was drafted is refused, with no second claim", () => {
    const h = world([IDEA_A], { tables: { idea_claims: [claim("idea-a", { state: "drafted", draft_artifact_id: "draft-first", expires_at: null })] } });
    assert.equal(reserve(h, offered, { artifactId: "idea-a", representationRevisionId: "rev-a" }).reason, IDEA_TAKEN_REASON);
    assert.equal(h.tables.idea_claims.length, 1);
  });

  test("a pick the offered list does not hold, or at another revision, is refused and nothing is written", () => {
    for (const pick of [{ artifactId: "idea-z", representationRevisionId: "rev-z" }, { artifactId: "idea-b", representationRevisionId: "rev-old" }]) {
      const h = world([IDEA_A, IDEA_B]);
      const r = reserve(h, offered, pick);
      assert.equal(r.reason, notOfferedReason(pick.artifactId, 2));
      assert.equal(dataCalls(h).length, 0);
      assert.ok(!r.visited.includes("reserve_write"));
    }
  });

  test("a pick against an empty or unusable list is refused", () => {
    for (const list of [[], [{ artifactId: "idea-b" }], [{ artifactId: "idea-b", representationRevisionId: 7 }], "not a list"]) {
      const h = world([]);
      assert.equal(reserve(h, list, pickB).reason, NO_LIST_REASON);
      assert.equal(dataCalls(h).length, 0);
    }
  });

  test("nothing picked is refused, nothing is chosen for the person", () => {
    for (const pick of ["", "   ", "{\"noPick\":true}", "not json", "[]", "null", "nan", "{\"artifactId\":\"idea-b\"}",
      "{\"artifactId\":\"idea-b\",\"representationRevisionId\":\"\"}", "{\"artifactId\":7,\"representationRevisionId\":\"rev-b\"}"]) {
      const h = world([IDEA_A, IDEA_B]);
      assert.equal(reserve(h, offered, pick).reason, NOTHING_PICKED_REASON, `pick ${pick}`);
      assert.equal(dataCalls(h).length, 0);
    }
  });

  test("a pick with surrounding white space and the module's lenient offered list are read as before", () => {
    const h = world([IDEA_A, IDEA_B]);
    const lenient = [null, 3, ["x"], { artifactId: "" }, ...offered];
    const r = reserve(h, lenient, `  ${JSON.stringify(pickB)}\n`);
    assert.equal(r.ideaArtifactId, "idea-b");
    const h2 = world([IDEA_A, IDEA_B]);
    assert.equal(reserve(h2, lenient, { artifactId: "idea-z", representationRevisionId: "r" }).reason, notOfferedReason("idea-z", 2));
  });

  test("an answer without a well-formed claim id is a failed reservation", () => {
    for (const claimIdOverride of [null, "not-a-uuid", `${randomUUID()}\n`]) {
      const h = world([IDEA_A, IDEA_B], { claimIdOverride });
      assert.equal(reserve(h, offered, pickB).reason, RESERVATION_WRITE_FAILED_REASON);
    }
  });

  test("every refusal sentence is within the host's bounds", () => {
    for (const s of [IDEA_TAKEN_REASON, NO_LIST_REASON, NOTHING_PICKED_REASON, RESERVATION_WRITE_FAILED_REASON,
      notOfferedReason("2f1d0c1e-6c2a-4f3e-9b7a-0d1c2b3a4f5e", 100)]) {
      assert.equal(sentenceIssue(s), null, s);
    }
  });
});

// ---------------------------------------------------------------------------
describe("complete", () => {
  const reservedFor = (extra = {}) => claim("idea-a", { claim_id: "00000000-0000-4000-8000-000000000001", ...extra });
  const call = { claimId: "00000000-0000-4000-8000-000000000001", ideaArtifactId: "idea-a" };
  const known = ["draft-one", "draft-other"];

  test("completes THIS RUN's reservation into the relation and files the review's targets", () => {
    const h = host({ known, tables: { idea_claims: [reservedFor()] } });
    const r = complete(h, call);
    assert.equal(r.ok, true);
    assert.deepEqual(JSON.parse(r.reviewTargets), [
      { artifactId: "draft-one", representationRevisionId: "draft-rev" },
      { artifactId: "image-one", representationRevisionId: "image-rev" },
    ]);
    const [row] = h.tables.idea_claims;
    assert.equal(row.state, "drafted");
    assert.equal(row.draft_artifact_id, "draft-one");
    assert.equal(row.expires_at, null);
    assert.equal(row.active_idea_key, "idea-a", "the active key stays held after drafting");
    const write = dataCalls(h, "updateWhere")[0].input;
    assert.deepEqual(write.where.run_id, { boundRun: true });
    assert.deepEqual(write.expect.expires_at, { afterNow: true });
  });

  test("a retry of the same completion completes the same row, never a second", () => {
    const h = host({ known, tables: { idea_claims: [reservedFor()] } });
    assert.equal(complete(h, call).ok, true);
    const again = complete(h, call);
    assert.equal(again.ok, true);
    assert.equal(JSON.parse(again.reviewTargets).length, 2);
    assert.equal(h.tables.idea_claims.length, 1);
  });

  // The written draft and its picture are reviewed whether or not the relation
  // landed, as the module filed them: a written draft is never lost, and the
  // person reviewing decides.
  const bothFiled = (r, draft = "draft-one") => assert.deepEqual(JSON.parse(r.reviewTargets), [
    { artifactId: draft, representationRevisionId: "draft-rev" },
    { artifactId: "image-one", representationRevisionId: "image-rev" },
  ]);

  test("a different-draft retry keeps the original draft, and the new draft is still reviewed", () => {
    const h = host({ known, tables: { idea_claims: [reservedFor()] } });
    complete(h, call);
    const other = complete(h, { ...call, draftArtifactId: "draft-other" });
    assert.equal(other.ok, false);
    bothFiled(other, "draft-other");
    assert.equal(h.tables.idea_claims[0].draft_artifact_id, "draft-one");
  });

  test("a missing or malformed claim, idea or draft never reaches the database", () => {
    for (const bad of [{ claimId: "" }, { claimId: "not-a-uuid" }, { claimId: `${call.claimId}\n` },
      { claimId: `x${call.claimId}` }, { ideaArtifactId: "  " }]) {
      const h = host({ known, tables: { idea_claims: [reservedFor()] } });
      const r = complete(h, { ...call, ...bad });
      assert.equal(r.ok, false);
      assert.equal(dataCalls(h).length, 0, JSON.stringify(bad));
      assert.ok(!r.visited.includes("complete_write"));
      bothFiled(r);
    }
    // A blank draft is no draft to review: the read of it stops the run.
    const h = host({ known, tables: { idea_claims: [reservedFor()] } });
    assert.throws(() => complete(h, { ...call, draftArtifactId: "" }), /artifacts_get/);
    assert.equal(dataCalls(h).length, 0);
  });

  test("a sibling run's claim, a released claim and a lapsed claim are never completed", () => {
    for (const extra of [{ run_id: "other-run" }, { state: "released", active_idea_key: null, expires_at: null },
      { expires_at: "2026-09-12T09:59:00.000Z" }, { expires_at: "2026-09-12T10:00:00.000Z" }]) {
      const h = host({ known, tables: { idea_claims: [reservedFor(extra)] } });
      const r = complete(h, call);
      assert.equal(r.ok, false, JSON.stringify(extra));
      assert.equal(h.tables.idea_claims[0].state, extra.state ?? "reserved");
      bothFiled(r);
    }
  });

  test("a claim that lapses after the run took it cannot be completed; the successor claim can", () => {
    const h = world([IDEA_A], { known, tables: { idea_claims: [reservedFor({ expires_at: "2026-09-12T09:59:00.000Z" })] } });
    const offered = prepare(h).ideas;
    const next = reserve(h, offered, { artifactId: "idea-a", representationRevisionId: "rev-a" });
    assert.notEqual(next.claimId, call.claimId);
    assert.equal(h.tables.idea_claims.length, 2, "the released history is kept beside the new claim");
    assert.equal(complete(h, call).ok, false);
    assert.equal(complete(h, { ...call, claimId: next.claimId }).ok, true);
  });

  test("a draft this run cannot see stops the run at the review's projection", () => {
    const h = host({ known: [], tables: { idea_claims: [reservedFor()] } });
    assert.throws(() => complete(h, call), /artifacts_get/);
  });
});

// ---------------------------------------------------------------------------
describe("review", () => {
  test("the LinkedIn post's review set is the written post, echoed to the gate", () => {
    const h = host({ known: ["li-1"] });
    const r = trace(h, "gather_linkedin_review", ["linkedin_review_gate"], {
      "write_linkedin.artifactId": "li-1", "write_linkedin.representationRevisionId": "li-rev",
    });
    assert.deepEqual(JSON.parse(r.valueAt("reviewTargets")), [{ artifactId: "li-1", representationRevisionId: "li-rev" }]);
    assert.equal(dataCalls(h).length, 0, "no row is read or written");
  });
  test("a missing or unreadable post stops the run", () => {
    for (const id of ["", "li-unknown"]) {
      const h = host({ known: ["li-1"] });
      assert.throws(() => trace(h, "gather_linkedin_review", ["linkedin_review_gate"], {
        "write_linkedin.artifactId": id, "write_linkedin.representationRevisionId": "x",
      }), /artifacts_get/);
    }
  });
});

// ---------------------------------------------------------------------------
describe("the graph and the manifest", () => {
  const into = (id) => oas.control_flow_connections.filter((e) => refOf(e.to_node) === id).map((e) => [refOf(e.from_node), e.from_branch ?? null]);
  const apiNodes = Object.values(refs).filter((n) => n.component_type === "ApiNode");

  test("only the designed paths reach the writes", () => {
    assert.deepEqual(into("release_lapsed_claims"), [["brand_voice_text_branch", "text"]]);
    assert.deepEqual(into("reserve_write"), [["reserve_pick_branch", "ok"]]);
    assert.deepEqual(into("emit_ideas_payload"), [["offer_branch", "some"]], "the idea step is reached only with an idea on offer");
    assert.deepEqual(into("complete_write"), [["complete_check_branch", "write"]]);
    assert.deepEqual(into("draft_flow"), [["reserve_outcome_branch", "ok"]]);
    assert.deepEqual(into("gather_draft_review").sort(), [
      ["complete_check_branch", "default"], ["complete_result_branch", "default"], ["complete_result_branch", "ok"],
    ], "the review's set is gathered on every road out of the completion");
    const writes = apiNodes.filter((n) => n.data?.tool === "extension_data" && n.data.input.operation !== "select").map((n) => n.id);
    assert.deepEqual(writes.sort(), ["complete_write", "release_lapsed_claims", "reserve_write"]);
    for (const n of apiNodes.filter((x) => x.data?.tool === "extension_data")) {
      if (n.data.input.table === "idea_drafts") assert.equal(n.data.input.operation, "select", `${n.id} only reads the old table`);
      assert.equal(n.metadata.cinatra.riskClass, n.data.input.operation === "select" ? "read_only" : "write");
    }
  });

  test("every refusal branch fails the run through run_refuse with the check's sentence", () => {
    for (const [branchId, refuse, source] of [["offer_branch", "offer_refuse", "offer"], ["reserve_pick_branch", "reserve_pick_refuse", "reserve_pick"],
      ["reserve_outcome_branch", "reserve_write_refuse", "reserve_outcome"]]) {
      assert.deepEqual(into(refuse), [[branchId, "default"]]);
      assert.equal(refs[refuse].data.tool, "run_refuse");
      assert.deepEqual(refs[refuse].data.input, { sentence: "{{ sentence }}" });
      const edge = oas.data_flow_connections.find((e) => refOf(e.destination_node) === refuse && e.destination_input === "sentence");
      assert.equal(refOf(edge.source_node), source);
      assert.equal(refs[`${refuse}d`].metadata.cinatra.purpose, "plain-language-ending-of-a-refused-idea-step");
    }
  });

  test("no step calls a module of this pack, and the pack ships no host-run code", () => {
    assert.ok(!JSON.stringify(oas).includes("extension_tool"));
    assert.ok(!JSON.stringify(oas).includes("stored_ideas"));
    assert.equal(manifest.cinatra.tools, undefined, "the manifest declares no tool");
    assert.equal(manifest.cinatra.migrationsDir, undefined, "and no migrations");
    assert.ok(!existsSync(join(root, "cinatra", "tools")));
    assert.ok(!existsSync(join(root, "cinatra", "migrations")));
    assert.deepEqual(manifest.cinatra.consumes, [{ primitive: "run_refuse", requirement: "optional" }]);
  });

  test("both tables stay declared: idea_claims written, idea_drafts read", () => {
    const names = manifest.cinatra.declaredTables.map((t) => t.name);
    assert.deepEqual(names, ["idea_drafts", "idea_claims"]);
  });
});
