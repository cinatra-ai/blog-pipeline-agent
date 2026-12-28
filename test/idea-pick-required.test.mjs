/**
 * THE IDEA STEP'S PICK IS ONE OFFERED ROW, AND NOTHING ELSE IS A PICK.
 *
 * The step is a choice of one (cinatra-ai/cinatra#5851): the host holds its
 * Continue until a person picks a row, and answers with the picked rows' ids
 * and titles, `{"selected":[{"id","title"}]}`, as the gate's one string. A row's
 * id is the idea's position in the offered list, short whatever the stored ids
 * are; the pick maps back to the artifact and the exact revision through the
 * offered rows only. The step
 * after the gate (the flow's reserve_pick check, cinatra-ai/cinatra#5107) takes
 * the idea only for exactly one row the list offered; everything else takes the
 * refusal branch with a plain sentence, and no reservation is written.
 *
 *   node --test test/idea-pick-required.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const OAS = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8"));
const STEPS = OAS.$referenced_components;
const CHOICE = STEPS.idea_selection_gate.metadata.cinatra.choice;
const SLOT = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\|\s*tojson\s*\|\s*replace\('`',\s*'\\\\u0060'\)\s*\}\}/g;

/** Runs a step as the runtime does: its template, then its jq programs. */
function run(wrap, step, inputs) {
  const text = STEPS[wrap].template.replace(SLOT, (_, name) => JSON.stringify(inputs[name]).replace(/`/g, "\\u0060"));
  const outputs = {};
  for (const output of STEPS[step].outputs) {
    let answer = null;
    try {
      answer = JSON.parse(
        execFileSync("jq", ["-c", STEPS[step].output_values[output.title]], {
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

/** The offered list, as the offer step builds it from two read ideas. */
const OFFERED = run("offer_wrap", "offer", {
  referencesJson: JSON.stringify([
    { artifactId: "idea-a", representationRevisionId: "rev-a" },
    { artifactId: "idea-b", representationRevisionId: "rev-b" },
  ]),
  contents: [
    { artifactId: "idea-a", text: "Title: Shipping on Fridays\n\nWhy a Friday deploy is a habit,\tnot a risk." },
    { artifactId: "idea-b", text: "Reading a run's own page" },
  ],
  contentsAgain: [],
}).ideas;

const chosen = (...ids) => JSON.stringify({ selected: ids.map((id) => ({ id, title: "as drawn" })) });

/** The stored answer the host resumes a step with when files were attached to it (cinatra-ai/cinatra#7570). */
const withFile = (text) =>
  JSON.stringify({
    text,
    attachments: [{ artifactId: "file-1", representationRevisionId: "file-rev-1", digest: "sha256:0", mime: "text/plain", originKind: "upload" }],
  });

describe("the idea step's rows", () => {
  it("are the offered ideas, each with an id that is its position in the list, its title and its detail", () => {
    assert.equal(CHOICE.rowsFrom, "ideas");
    assert.deepEqual(
      OFFERED.map(({ id, title, detail }) => ({ id, title, detail })),
      [
        { id: "idea-1", title: "Shipping on Fridays", detail: "Why a Friday deploy is a habit, not a risk." },
        { id: "idea-2", title: "Reading a run's own page", detail: undefined },
      ],
    );
  });

  it("keep each id short and unique when the stored ids are long or repeat", () => {
    const longId = "a".repeat(300);
    const longRev = "r".repeat(300);
    const rows = run("offer_wrap", "offer", {
      referencesJson: JSON.stringify([
        { artifactId: longId, representationRevisionId: longRev },
        { artifactId: longId, representationRevisionId: longRev },
      ]),
      contents: [
        { artifactId: longId, text: "First" },
        { artifactId: longId, text: "Second" },
      ],
      contentsAgain: [],
    }).ideas;
    assert.deepEqual(rows.map((row) => row.id), ["idea-1", "idea-2"]);
    assert.ok(rows.every((row) => row.id.length <= 128), "an id within the surface's id bound");
    const result = run("reserve_pick_wrap", "reserve_pick", { selectedIdeaJson: chosen("idea-1"), ideas: rows });
    assert.equal(result.verdict, "ok");
    assert.equal(result.ideaArtifactId, longId);
    assert.equal(result.ideaRevisionId, longRev);
  });

  it("number the rows offered, after an idea that could not be read is left out", () => {
    const rows = run("offer_wrap", "offer", {
      referencesJson: JSON.stringify([
        { artifactId: "idea-unread", representationRevisionId: "rev-u" },
        { artifactId: "idea-b", representationRevisionId: "rev-b" },
      ]),
      // The first idea's text was cut short by the read, so it is not offered.
      contents: [
        { artifactId: "idea-unread", text: "cut", truncated: true },
        { artifactId: "idea-b", text: "Reading a run's own page" },
      ],
      contentsAgain: [],
    }).ideas;
    assert.deepEqual(rows.map(({ id, artifactId }) => ({ id, artifactId })), [{ id: "idea-1", artifactId: "idea-b" }]);
    const result = run("reserve_pick_wrap", "reserve_pick", { selectedIdeaJson: chosen("idea-1"), ideas: rows });
    assert.equal(result.verdict, "ok");
    assert.equal(result.ideaArtifactId, "idea-b");
  });
});

describe("an offerable idea", () => {
  // ONE definition decides both the rows the step offers and the rows its pick check accepts.
  const definitionIn = (program) => program.match(/def offerable: [^;]*;/)?.[0];

  it("is defined once, the same in every program that offers rows or checks a pick", () => {
    const programs = [
      ...["ideas", "reason", "offering"].map((name) => STEPS.offer.output_values[name]),
      ...Object.values(STEPS.reserve_pick.output_values),
    ];
    const definitions = new Set(programs.map(definitionIn));
    assert.equal(definitions.size, 1);
    assert.ok([...definitions][0], "every program carries the definition");
  });

  it("is an idea read as the latest revision, offered with that revision, and its pick is taken", () => {
    const rows = run("offer_wrap", "offer", {
      referencesJson: JSON.stringify([{ artifactId: "idea-l", representationRevisionId: "" }]),
      contents: [{ artifactId: "idea-l", representationRevisionId: "rev-latest", text: "Latest idea" }],
      contentsAgain: [],
    }).ideas;
    assert.deepEqual(rows.map(({ id, representationRevisionId }) => ({ id, representationRevisionId })), [
      { id: "idea-1", representationRevisionId: "rev-latest" },
    ]);
    const result = run("reserve_pick_wrap", "reserve_pick", { selectedIdeaJson: chosen("idea-1"), ideas: rows });
    assert.equal(result.verdict, "ok");
    assert.equal(result.ideaRevisionId, "rev-latest");
  });

  it("is never an idea with no revision at all or with no text: such an idea is left out before the rows are numbered", () => {
    const offer = run("offer_wrap", "offer", {
      referencesJson: JSON.stringify([
        { artifactId: "idea-norev", representationRevisionId: "" },
        { artifactId: "idea-empty", representationRevisionId: "rev-e" },
        { artifactId: "idea-good", representationRevisionId: "rev-g" },
      ]),
      contents: [
        { artifactId: "idea-norev", text: "No revision" },
        { artifactId: "idea-empty", text: " \n\t " },
        { artifactId: "idea-good", text: "Good idea" },
      ],
      contentsAgain: [],
    });
    assert.deepEqual(offer.ideas.map(({ id, artifactId }) => ({ id, artifactId })), [{ id: "idea-1", artifactId: "idea-good" }]);
    assert.equal(offer.offering, "some");
    // Every row offered can be picked.
    for (const row of offer.ideas) {
      assert.equal(run("reserve_pick_wrap", "reserve_pick", { selectedIdeaJson: chosen(row.id), ideas: offer.ideas }).verdict, "ok");
    }
  });

  it("is never an idea whose row title is blank: the title is derived first, from the first line only, and the row shows that same title", () => {
    const nbsp = String.fromCodePoint(0xa0);
    const ideas = [
      { artifactId: "idea-label-only", text: "Title:" },
      { artifactId: "idea-good-1", text: "Title: First good\nmore" },
      // The title is the first line: a blank first line gives a blank title, though text follows.
      { artifactId: "idea-blank-first", text: `  ${nbsp}\nText below a blank first line` },
      { artifactId: "idea-label-space", text: `title ${String.fromCodePoint(0x3000)}:\t\nbody` },
      { artifactId: "idea-control", text: `${String.fromCodePoint(1)}\nbody` },
      { artifactId: "idea-good-2", text: "Second good" },
    ];
    const offer = run("offer_wrap", "offer", {
      referencesJson: JSON.stringify(ideas.map(({ artifactId }) => ({ artifactId, representationRevisionId: `rev-${artifactId}` }))),
      contents: ideas,
      contentsAgain: [],
    });
    assert.deepEqual(offer.ideas.map(({ id, artifactId, title }) => ({ id, artifactId, title })), [
      { id: "idea-1", artifactId: "idea-good-1", title: "First good" },
      { id: "idea-2", artifactId: "idea-good-2", title: "Second good" },
    ]);
    assert.equal(offer.offering, "some");
    // Only such ideas: nothing to offer, and the run ends in front of the step.
    const blankOnly = run("offer_wrap", "offer", {
      referencesJson: JSON.stringify(ideas.filter((i) => !i.artifactId.startsWith("idea-good")).map(({ artifactId }) => ({ artifactId, representationRevisionId: "rev" }))),
      contents: ideas.filter((i) => !i.artifactId.startsWith("idea-good")),
      contentsAgain: [],
    });
    assert.deepEqual(blankOnly.ideas, []);
    assert.equal(blankOnly.offering, "none");
    assert.match(blankOnly.reason, /There is no blog idea left to draft/);
    // A row with a blank title is no row the pick check accepts.
    const blankRow = { id: "idea-1", artifactId: "idea-label-only", representationRevisionId: "rev", title: " ", text: "Title:" };
    assert.notEqual(run("reserve_pick_wrap", "reserve_pick", { selectedIdeaJson: chosen("idea-1"), ideas: [blankRow] }).verdict, "ok");
  });

  it("ends the run in front of the step when no idea is offerable", () => {
    const offer = run("offer_wrap", "offer", {
      referencesJson: JSON.stringify([{ artifactId: "idea-empty", representationRevisionId: "rev-e" }]),
      contents: [{ artifactId: "idea-empty", text: "" }],
      contentsAgain: [],
    });
    assert.deepEqual(offer.ideas, []);
    assert.equal(offer.offering, "none");
    assert.match(offer.reason, /There is no blog idea left to draft/);
  });
});

describe("the picked row's own idea", () => {
  // The same idea listed twice (the same artifact and revision) with a different text in each row.
  const twice = () =>
    run("offer_wrap", "offer", {
      referencesJson: JSON.stringify([
        { artifactId: "idea-x", representationRevisionId: "rev-x" },
        { artifactId: "idea-x", representationRevisionId: "rev-x" },
      ]),
      contents: [
        { artifactId: "idea-x", text: "First copy" },
        { artifactId: "idea-x", text: "Second copy" },
      ],
      contentsAgain: [],
    }).ideas;

  it("is the idea handed to the draft: picking the second of two equal rows drafts the second", () => {
    const rows = twice();
    assert.deepEqual(rows.map((row) => row.id), ["idea-1", "idea-2"]);
    const second = run("reserve_pick_wrap", "reserve_pick", { selectedIdeaJson: chosen("idea-2"), ideas: rows });
    assert.equal(second.verdict, "ok");
    assert.equal(second.idea, "Second copy");
    const first = run("reserve_pick_wrap", "reserve_pick", { selectedIdeaJson: chosen("idea-1"), ideas: rows });
    assert.equal(first.idea, "First copy");
  });

  it("is no idea when no row is picked", () => {
    const none = run("reserve_pick_wrap", "reserve_pick", { selectedIdeaJson: chosen(), ideas: twice() });
    assert.notEqual(none.verdict, "ok");
    assert.equal(none.idea, "");
  });

  it("keep a long title and detail within the surface's text bound", () => {
    const [row] = run("offer_wrap", "offer", {
      referencesJson: JSON.stringify([{ artifactId: "idea-c", representationRevisionId: "rev-c" }]),
      contents: [{ artifactId: "idea-c", text: `${"t".repeat(5000)}\n${"d".repeat(5000)}` }],
      contentsAgain: [],
    }).ideas;
    assert.equal(row.title.length, 200);
    assert.equal(row.detail.length, 280);
  });
});

describe("the pick at the reserve step", () => {
  it("takes the idea of exactly one offered row", () => {
    const result = run("reserve_pick_wrap", "reserve_pick", { selectedIdeaJson: chosen("idea-2"), ideas: OFFERED });
    assert.equal(result.verdict, "ok");
    assert.equal(result.ideaArtifactId, "idea-b");
    assert.equal(result.ideaRevisionId, "rev-b");
  });

  // red-first-pin: an idea picked with an attached file ended the run as nothing picked (cinatra-ai/cinatra#7570)
  it("takes the same idea when the answer came with an attached file, and refuses the same picks", () => {
    const pickOf = (selectedIdeaJson) => run("reserve_pick_wrap", "reserve_pick", { selectedIdeaJson, ideas: OFFERED });
    assert.equal(pickOf(withFile(chosen("idea-2"))).ideaArtifactId, "idea-b");
    for (const pick of [chosen("idea-2"), chosen(), chosen("idea-3"), ""]) {
      assert.deepEqual(pickOf(withFile(pick)), pickOf(pick));
    }
  });

  for (const [name, pick] of [
    ["no row", chosen()],
    ["two rows", chosen("idea-1", "idea-2")],
    ["a row the list did not offer", chosen("idea-3")],
    ["an offered idea's own artifact id instead of its row", chosen("idea-b")],
    ["a blank answer", ""],
    ["text that is no answer", "idea-b"],
  ]) {
    it(`with ${name}, takes the refusal branch with a reason, and the write is not reached`, () => {
      const result = run("reserve_pick_wrap", "reserve_pick", { selectedIdeaJson: pick, ideas: OFFERED });
      assert.notEqual(result.verdict, "ok");
      assert.ok(!Object.hasOwn(STEPS.reserve_pick_branch.mapping, result.verdict), "the verdict takes the default branch");
      assert.notEqual(String(result.sentence).trim(), "", "the run ends with a plain reason");
      const into = OAS.control_flow_connections
        .filter((e) => e.to_node.$component_ref === "reserve_write")
        .map((e) => [e.from_node.$component_ref, e.from_branch]);
      assert.deepEqual(into, [["reserve_pick_branch", "ok"]], "only an ok verdict reaches the write");
      assert.equal(result.ideaArtifactId, "", "no idea was handed on");
    });
  }
});
