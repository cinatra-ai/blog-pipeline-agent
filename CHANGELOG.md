# Changelog

All notable changes to this project are documented here, derived from the
project's merged pull request and release-tag history.

## v0.2.16 — unreleased

- chore: the embedded copies of the draft writer and the LinkedIn writer are the sources at 0.2.5 and 0.2.1. In each, the `write` step now states its empty tool list (`metadata.cinatra.tools`) and describes it, as the source does. No step, instruction or call of the flow changes

## v0.2.15 — unreleased

- feat: the pipeline saves the draft writer's excerpt on the blog post as `postExcerpt` when the excerpt is present
- chore: the embedded copies of the draft writer, the image generator and the LinkedIn writer record the source version each one equals (0.2.4, 0.1.10 and 0.2.0) and declare, in `metadata.cinatra.embeddedDifferences`, each place where the pipeline differs from its source, with the reason: the pipeline files the draft and the LinkedIn post itself, so the embedded ends declare no artifact; and the writer and the image generator get their project id and an empty list of background references from the start of the copy. No step of the flow changes

## v0.2.14 — unreleased

- feat: the reading of the company's web page declares that it may fail without stopping the run (`metadata.cinatra.optional` on the step `website_flow`, the pipeline's own declaration for its own step, with `riskClass` `read_only`). It tolerates both kinds of failure: a call that could not run (the model service did not answer, answered an error, the network was down) and a read that ran and reported it could not do its work. The default for its one read output, `items`, is the empty list, so the cues step writes no cues and the image step's prompt carries the old code's no-cues line, as the code that left core did on any failure of the read. This ends the stated limit of the v0.2.11 entry. The embedded web reading agent copy is now the source at 0.1.4: its `extract` step lists the one tool it is offered, `web_search`, in `metadata.cinatra.tools`, which the rules for an optional model step need; the step's instruction and call are unchanged. Nothing else in the flow changes

## v0.2.13 — unreleased

- fix: the embedded image step can read the context of its imagePromptContext slot, as the image generator at version 0.1.10 does. The copy now lists exactly one tool in `metadata.cinatra.tools`, `artifact_representation_get`, and its instruction allows that one read tool, for the content of a reference in `imagePromptContextContextSlotBindings`, instead of forbidding every tool. No other tool is offered. The copy still equals the generator step in its instruction, and the test pins that by the generator hash

## v0.2.12 — unreleased

- fix: the embedded web reading agent copy declares its two differences from the source, in `metadata.cinatra.embeddedDifferences`: the steps `schema_road` and `schema_ref` carry `metadata.cinatra.publishes` false here, as this pack's publish gate asks of every step that is not read-only, while the source declares no metadata on them. The flow itself does not change; the copy is now equal to the source except for the differences it declares

## v0.2.11 — unreleased

- feat: the featured image matches the company's website again, as the blog image code that left core made it. Before the image step the run reads the page at its company address through the embedded web reading agent (`@cinatra-ai/web-scrape-agent`) for the cues that code read there: the page title, the meta description, the theme colour and a sample of the visible text. They reach the image step as its `websiteStyleCues` input, whose instruction carries that code's sentence: "The image should feel like it belongs on the company's website and should match its visual tone, color direction, and level of sophistication as closely as the provided website cues allow." The sentence is in every prompt; with no company address, or a page that gives no cues, the prompt carries the old code's line "Website style cues: unavailable, use a tasteful modern website hero style." instead of cues. A hard error of the reading call itself (the model bridge failing) still stops the run at that step: the flow format core runs has no step that catches a child's error

## v0.2.10 — unreleased

- fix: the featured image step's instruction carries the picture rules of the blog image code that left core: one original landscape 16:9 hero image for a company blog post, in a clean, modern, editorial website style, as a polished marketing-editorial illustration or art-directed scene that makes the main business idea clear; no text, letters, logos, interface screenshots, watermarks or split-panel layouts; no named people, podcast guests, speakers or recognizable brands from the post. The brand voice may shape the look but is never drawn in the picture as a logo or a name. The prompt ends with closing sentences that state every one of these rules, also when a caller hands the step its prompt. The embedded step equals the image generator's own step, and a test pins that

## v0.2.9 — unreleased

- feat: the idea step is a choice of one stored idea that Cinatra draws (`metadata.cinatra.choice`); the pack's own screen for it, its field-renderer binding and its React peer are removed. Each offered idea is a row with its title and the start of its text, and the draft step receives the whole idea. An idea whose title (its first line, without a `Title:` label) is blank is not offered. With no idea left the run ends in front of the step with the plain reason, instead of showing an empty list

## v0.2.8 — 2026-11-30

- fix: the version rises with the changed flow, so an installation that decides by version takes the newer flow (the stored-ideas gate runs with the flow's own steps, the two children's brand voice steps are embedded again, and no tool module remains)

## v0.2.4 — 2026-09-17

- fix: the step that asks a person to pick a stored blog idea draws its list again — the select-idea gate surfaces its declared inputs, so the ideas on offer and the reason behind the offer reach the step instead of leaving it saying there is nothing to pick (#65)

## v0.2.3 — 2026-09-16

- chore: the stored-ideas gate is written as what it now is — a tool this package declares, which the pipeline's three fixed steps reach through the one generic extension-tool dispatch Cinatra offers every extension — and the refusal a caller reads when it names no artifact type is prefixed by that declared tool name (`stored_ideas`) instead of the tool name the host used to own
- ci: this package's named verification suite is committed at `.github/gate-suite.json` — the four checks this repository's main ruleset requires, each with the reusable workflow and the engine commit its own caller pins, the attribution gate by name, and the central high-risk path set it extends

## v0.2.2 — 2026-09-13

- fix: the flow carries the brand-voice pause the plan names — a `brand_voice_gate` pause between the reservation and the draft, declared like the pipeline's other gates so it is drawn as a rail entry, and its pick is handed down to the writing step's `voice` input, which no step of the run had ever filled (#62)

## v0.2.1 — 2026-09-13

- feat: the pipeline no longer composes a reviewer of its own — the draft-review step is now a pure mid-run hold and the approve / request-changes / reject decision is taken on the review step Cinatra opens for the generated draft (core artifact-lifecycle interception). The four metadata-only child review gate steps and the required `@cinatra-ai/reviewer-agent` runtime dependency are removed; `renderer-binding-gate.mjs` gains a fail-closed exact-identity ratchet against the retired lifecycle agents (#59)
- chore: republish the stored-ideas declaration (`blog_pipeline_ideas`) that changed after 0.2.0 was published, so version-pinned installs resolve the current manifest (#60)

## v0.1.2 — 2026-07-07

- fix: the idea-selection gate receives the generated ideas as a declared input and presents them to the reviewer, and the draft-review step is a real pause instead of an auto-skip (#30)
- feat: the draft and LinkedIn-post outputs are bound to declarative artifact materialization, producing blog-post artifacts on run completion — requires Cinatra 0.1.7 (#29)
- chore(deps): cross-extension agent dependencies declared as caret semver ranges, so a patch release of a dependency no longer strands this extension (#28)
- chore(deps): declare `cinatra.consumes` for closure-gate enrollment (#26)
- chore: drop the redundant OAS version copy (#25) and the legacy `cinatra.agentDependencies` map (#23)
- ci(release): pin the release workflow to the gated reusable extension-release flow (release-approval wall) (#22)
- docs/ci: README expanded to the org standard (#15); source-leak-gate callers adopted (#17, #18); private tracker references stripped from public source (#19)

## v0.1.1 — 2026-06-23

- Release prep: required dependencies pinned to exact promoted versions (#14)
- ci: org gate suite adopted — source-leak, actions-pinned, attribution (WARN), extension-to-host IoC conformance, secret-scan, tag-driven GitHub release (#1–#4, #10–#13)
- chore: packaging hygiene (npm files allowlist, source-archive export-ignore), .gitignore, Renovate (#3, #6, #8)

## v0.1.0 — 2026-06-04

- Initial release.
